import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyCleanWorkspaceUpgradeIfNeeded, CLEAN_UPGRADE_SENTINEL } from '../src/infrastructure/projects/clean-upgrade.js';

test('one-time clean workspace upgrade clears old projects and discovery.sqlite once while preserving profiles and secrets', () => {
  const userData = mkdtempSync(join(tmpdir(), 'csd-clean-upgrade-'));
  try {
    const dataDir = join(userData, 'data');
    const projectsDir = join(dataDir, 'projects', 'old-proj', 'data');
    const profilesDir = join(dataDir, 'profiles');
    const snapshotsDir = join(dataDir, 'session-snapshots');
    const secretsDir = join(userData, 'secrets');
    mkdirSync(projectsDir, { recursive: true });
    mkdirSync(profilesDir, { recursive: true });
    mkdirSync(snapshotsDir, { recursive: true });
    mkdirSync(secretsDir, { recursive: true });

    writeFileSync(join(dataDir, 'projects', 'index.json'), '{"projects":[{"id":"old-proj"}]}');
    writeFileSync(join(projectsDir, 'old-run.json'), '{"bugged":true}');
    writeFileSync(join(dataDir, 'discovery.sqlite'), 'old-sqlite');
    writeFileSync(join(profilesDir, 'profiles.json'), '{"profiles":["fb-1","th-1"]}');
    writeFileSync(join(snapshotsDir, 'snap.json'), '{"cookies":true}');
    writeFileSync(join(secretsDir, 'managed.bin'), 'encrypted-session');

    // Disabled mode does nothing
    const skipped = applyCleanWorkspaceUpgradeIfNeeded({ dataDirectory: dataDir, enabled: false });
    assert.equal(skipped.performed, false);
    assert.equal(existsSync(join(dataDir, 'projects', 'index.json')), true);

    // First enabled boot cleans old projects + discovery.sqlite, preserves profiles/snapshots/secrets
    const first = applyCleanWorkspaceUpgradeIfNeeded({ dataDirectory: dataDir, enabled: true });
    assert.equal(first.performed, true);
    assert.equal(first.removedProjects, true);
    assert.equal(first.removedDiscoveryDb, true);
    assert.equal(existsSync(join(dataDir, 'projects')), false);
    assert.equal(existsSync(join(dataDir, 'discovery.sqlite')), false);
    assert.equal(readFileSync(join(profilesDir, 'profiles.json'), 'utf8'), '{"profiles":["fb-1","th-1"]}');
    assert.equal(readFileSync(join(snapshotsDir, 'snap.json'), 'utf8'), '{"cookies":true}');
    assert.equal(readFileSync(join(secretsDir, 'managed.bin'), 'utf8'), 'encrypted-session');
    assert.equal(existsSync(join(dataDir, CLEAN_UPGRADE_SENTINEL)), true);

    // Create a fresh v0.5.2 project, then boot a second time -> MUST NOT delete new projects!
    const freshProject = join(dataDir, 'projects', 'fresh-proj');
    mkdirSync(freshProject, { recursive: true });
    writeFileSync(join(freshProject, 'run.json'), '{"fresh":true}');
    const second = applyCleanWorkspaceUpgradeIfNeeded({ dataDirectory: dataDir, enabled: true });
    assert.equal(second.performed, false);
    assert.equal(existsSync(join(freshProject, 'run.json')), true);
  } finally {
    rmSync(userData, { recursive: true, force: true });
  }
});
