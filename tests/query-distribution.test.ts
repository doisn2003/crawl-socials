import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_FACEBOOK_CORE_SHARED_COUNT,
  distributeProfileQueries,
  validateQueryDistributionPreferences,
} from '../src/domain/query-distribution.js';

const makeQueries = (count: number) => Array.from({ length: count }, (_, i) => `từ khóa ${i + 1}`);

test('single profile always receives 100% of queries in exact priority order', () => {
  const queries = makeQueries(210);
  const fb = distributeProfileQueries({ platform: 'facebook', queries, profileIds: ['fb-1'] });
  const th = distributeProfileQueries({ platform: 'threads', queries, profileIds: ['th-1'] });
  assert.deepEqual(fb.get('fb-1'), queries);
  assert.deepEqual(th.get('th-1'), queries);
});

test('2 Facebook profiles default to CORE_SHARED_SHARDED: Top 40 core shared + remaining 170 sharded evenly', () => {
  const queries = makeQueries(210);
  const dist = distributeProfileQueries({
    platform: 'facebook',
    queries,
    profileIds: ['fb-dokien', 'fb-samngocdoi'],
  });
  const a = dist.get('fb-dokien')!;
  const b = dist.get('fb-samngocdoi')!;
  assert.equal(DEFAULT_FACEBOOK_CORE_SHARED_COUNT, 40);
  // Top 40 core appear first and identically on BOTH Facebook profiles (to cover distinct private groups).
  assert.deepEqual(a.slice(0, 40), queries.slice(0, 40));
  assert.deepEqual(b.slice(0, 40), queries.slice(0, 40));
  // Remaining 170 expansion queries are split evenly (85 + 85) with zero overlap.
  const expA = a.slice(40);
  const expB = b.slice(40);
  assert.equal(expA.length, 85);
  assert.equal(expB.length, 85);
  assert.equal(a.length, 125);
  assert.equal(b.length, 125);
  const setA = new Set(expA);
  for (const q of expB) assert.equal(setA.has(q), false);
  // Union covers 100% of all 210 queries.
  assert.equal(new Set([...a, ...b]).size, 210);
  // Priority order within each profile's expansion is monotonically increasing.
  const idx = (q: string) => Number(q.split(' ').pop());
  for (let i = 1; i < expA.length; i++) assert.ok(idx(expA[i]!) > idx(expA[i - 1]!));
  for (let i = 1; i < expB.length; i++) assert.ok(idx(expB[i]!) > idx(expB[i - 1]!));
});

test('3 Facebook profiles share Top 40 core and shard remaining queries evenly', () => {
  const queries = makeQueries(190);
  const dist = distributeProfileQueries({
    platform: 'facebook',
    queries,
    profileIds: ['fb-1', 'fb-2', 'fb-3'],
  });
  for (const id of ['fb-1', 'fb-2', 'fb-3']) {
    const list = dist.get(id)!;
    assert.deepEqual(list.slice(0, 40), queries.slice(0, 40));
    assert.equal(list.length, 40 + 50);
  }
  const union = new Set([...dist.get('fb-1')!, ...dist.get('fb-2')!, ...dist.get('fb-3')!]);
  assert.equal(union.size, 190);
});

test('multiple Threads profiles default to SHARD_ALL with zero core duplication', () => {
  const queries = makeQueries(100);
  const dist = distributeProfileQueries({
    platform: 'threads',
    queries,
    profileIds: ['th-1', 'th-2'],
  });
  const a = dist.get('th-1')!;
  const b = dist.get('th-2')!;
  assert.equal(a.length, 50);
  assert.equal(b.length, 50);
  assert.equal(new Set([...a, ...b]).size, 100);
});

test('explicit distribution overrides (DUPLICATE_ALL, SHARD_ALL, custom facebookCoreSharedCount) work and reject invalid inputs', () => {
  const queries = makeQueries(100);
  const dup = distributeProfileQueries({
    platform: 'facebook',
    queries,
    profileIds: ['fb-1', 'fb-2'],
    preferences: { mode: 'DUPLICATE_ALL' },
  });
  assert.equal(dup.get('fb-1')!.length, 100);
  assert.equal(dup.get('fb-2')!.length, 100);

  const customCore = distributeProfileQueries({
    platform: 'facebook',
    queries,
    profileIds: ['fb-1', 'fb-2'],
    preferences: { mode: 'CORE_SHARED_SHARDED', facebookCoreSharedCount: 20 },
  });
  assert.equal(customCore.get('fb-1')!.length, 60);
  assert.equal(customCore.get('fb-2')!.length, 60);
  assert.deepEqual(customCore.get('fb-1')!.slice(0, 20), queries.slice(0, 20));
  assert.deepEqual(customCore.get('fb-2')!.slice(0, 20), queries.slice(0, 20));

  assert.deepEqual(validateQueryDistributionPreferences({ mode: 'CORE_SHARED_SHARDED', facebookCoreSharedCount: 40 }),
    { mode: 'CORE_SHARED_SHARDED', facebookCoreSharedCount: 40 });
  assert.throws(() => validateQueryDistributionPreferences({ mode: 'BOGUS' }), /QUERY_DISTRIBUTION_INVALID/);
  assert.throws(() => validateQueryDistributionPreferences({ facebookCoreSharedCount: -1 }), /QUERY_DISTRIBUTION_INVALID/);
  assert.throws(() => validateQueryDistributionPreferences({ unknown: true }), /QUERY_DISTRIBUTION_INVALID/);
});
