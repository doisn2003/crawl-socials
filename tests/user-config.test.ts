import assert from 'node:assert/strict';
import test from 'node:test';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicJson, createUserConfigStore, fsErrorCode, parseUserConfig } from '../src/infrastructure/config/user-config.js';
import { MAX_SEARCH_QUERIES } from '../src/shared/collection-limits.js';

function temporary(work: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), 'csd-user-config-'));
  try { work(directory); }
  finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('csd-user-config-'));
    rmSync(directory, { recursive: true, force: true });
  }
}

test('new user configuration has no seeded keywords and saves an intentionally empty list', () => temporary(directory => {
  const store = createUserConfigStore(directory);
  assert.deepEqual(store.read(), { keywords: [], minimumPosts: 1000 });
  assert.equal(existsSync(join(directory, 'user-config.json')), false);
  assert.deepEqual(store.save({ keywords: [], minimumPosts: 17 }), { keywords: [], minimumPosts: 17 });
  assert.deepEqual(createUserConfigStore(directory).read(), { keywords: [], minimumPosts: 17 });
}));

test('legacy call caps migrate to money-only user settings without changing money or unrelated configuration', () => temporary(directory => {
  const store = createUserConfigStore(directory);
  const old = { keywords: ['người học tiếng Anh'], minimumPosts: 1000, spendLimits: { totalUsd: 3, dailyUsd: 2, maxCalls: 3 } };
  const expected = { ...old, spendLimits: { totalUsd: 3, dailyUsd: 2 } };
  const file = join(directory, 'user-config.json'); writeFileSync(file, JSON.stringify(old));
  assert.deepEqual(store.read(), expected);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).spendLimits.maxCalls, 3, 'reading does not rewrite original settings');
  assert.deepEqual(store.save(expected), expected);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), expected);
  for (const limits of [null, { totalUsd: 3 }, { totalUsd: -1, dailyUsd: 3 }, { totalUsd: 3, dailyUsd: 3, unknown: 1 }]) {
    assert.throws(() => store.save({ ...old, spendLimits: limits }), /CONFIG_INVALID/);
  }
}));

test('saved keywords trim, normalize Unicode and deduplicate without replacing the user topic', () => temporary(directory => {
  const store = createUserConfigStore(directory);
  const expected = { keywords: ['cà phê', 'quán nhỏ'], minimumPosts: 51 };
  assert.deepEqual(store.save({ keywords: ['  cà phê  ', 'cà phê', 'quán nhỏ'], minimumPosts: 51 }), expected);
  assert.deepEqual(createUserConfigStore(directory).read(), expected);
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'user-config.json'), 'utf8')), expected);
}));

test('configuration rejects malformed values and unsupported targets before touching the saved file', () => temporary(directory => {
  const store = createUserConfigStore(directory);
  const original = { keywords: ['người dùng chọn'], minimumPosts: 10 };
  store.save(original);
  const invalid: unknown[] = [
    null, [], { keywords: [], minimumPosts: '10' }, { keywords: [], minimumPosts: 0 },
    { keywords: [], minimumPosts: 5001 }, { keywords: [], minimumPosts: 1.5 },
    { keywords: [], minimumPosts: 10, trial: true }, { keywords: [''], minimumPosts: 10 },
    { keywords: ['   '], minimumPosts: 10 }, { keywords: ['line\nbreak'], minimumPosts: 10 },
    { keywords: [17], minimumPosts: 10 }, { keywords: ['x'.repeat(201)], minimumPosts: 10 },
    { keywords: Array.from({ length: MAX_SEARCH_QUERIES + 1 }, (_, index) => String(index)), minimumPosts: 10 },
  ];
  for (const value of invalid) assert.throws(() => store.save(value), /CONFIG_INVALID/);
  assert.deepEqual(store.read(), original);
  assert.deepEqual(parseUserConfig({ keywords: ['x'], minimumPosts: 5000 }), { keywords: ['x'], minimumPosts: 5000 });
}));

test('write failure preserves the last saved config; corrupt files fail visibly instead of resetting user input', () => temporary(directory => {
  const file = join(directory, 'user-config.json'), store = createUserConfigStore(directory);
  store.save({ keywords: ['đã lưu'], minimumPosts: 4 });
  const originalRename = fs.renameSync;
  fs.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
    if (String(target) === file) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return originalRename(source, target);
  }) as typeof fs.renameSync;
  try { assert.throws(() => store.save({ keywords: ['chưa lưu'], minimumPosts: 5 }), /ENOSPC/); }
  finally { fs.renameSync = originalRename; }
  assert.deepEqual(store.read(), { keywords: ['đã lưu'], minimumPosts: 4 });
  assert.equal(readdirSync(directory).some(name => name.endsWith('.tmp')), false);
  writeFileSync(file, '{broken');
  assert.throws(() => store.read(), /CONFIG_READ_FAILED/);
  assert.equal(readFileSync(file, 'utf8'), '{broken');
}));

test('atomicJson retries transient Windows EPERM/EBUSY lock errors and cleans up temp files on exhaustion', () => temporary(directory => {
  const file = join(directory, 'locked.json');
  const pauses: number[] = [];
  let renameAttempts = 0;
  atomicJson(file, { ok: true, count: 42 }, 2, {
    pause: ms => pauses.push(ms),
    rename(source, target) {
      const errCode = ['EPERM', 'EBUSY', 'EACCES'][renameAttempts++];
      if (errCode) throw Object.assign(new Error(errCode + ': locked'), { code: errCode });
      fs.renameSync(source, target);
    },
  });
  assert.deepEqual(pauses, [20, 40, 60]);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ok: true, count: 42 });
  assert.equal(readdirSync(directory).some(name => name.endsWith('.tmp')), false);

  assert.throws(() => atomicJson(file, { ok: false }, 2, {
    maxRetries: 2,
    pause: () => {},
    rename() { throw Object.assign(new Error('EPERM: permanently locked'), { code: 'EPERM' }); },
  }), /EPERM/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ok: true, count: 42 });
  assert.equal(readdirSync(directory).some(name => name.endsWith('.tmp')), false);

  assert.equal(fsErrorCode(Object.assign(new Error('locked'), { code: 'EPERM' })), 'STORAGE_FILE_LOCKED');
  assert.equal(fsErrorCode(Object.assign(new Error('busy'), { code: 'EBUSY' })), 'STORAGE_FILE_LOCKED');
  assert.equal(fsErrorCode(Object.assign(new Error('full'), { code: 'ENOSPC' })), 'STORAGE_DISK_FULL');
  assert.equal(fsErrorCode(Object.assign(new Error('rofs'), { code: 'EROFS' })), 'STORAGE_EROFS');
  assert.equal(fsErrorCode(new Error('QUERY_FAILED')), null);
}));
