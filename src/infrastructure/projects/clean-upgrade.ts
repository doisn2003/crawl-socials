import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicJson } from '../config/user-config.js';

export const CLEAN_UPGRADE_SENTINEL = '.tinycafe-v052-clean-reset.json';

export interface CleanUpgradeResult {
  performed: boolean;
  removedProjects: boolean;
  removedDiscoveryDb: boolean;
}

/**
 * One-time clean workspace reset for non-tech Tiny Cafe staff upgrading over v0.5.1.
 * Clears ONLY old/corrupted project & crawl data (`data/projects` and stray root `discovery.sqlite`)
 * so old test runs are never re-uploaded to PostgreSQL — while preserving 100% of:
 * - `secrets/` (FindLink account session + registered device key)
 * - `data/profiles/`, `data/session-snapshots/`, and Electron `Partitions/` (logged-in FB/Threads accounts).
 */
export function applyCleanWorkspaceUpgradeIfNeeded(options: {
  dataDirectory: string;
  enabled: boolean;
}): CleanUpgradeResult {
  if (!options.enabled) {
    return { performed: false, removedProjects: false, removedDiscoveryDb: false };
  }
  mkdirSync(options.dataDirectory, { recursive: true });
  const sentinelPath = join(options.dataDirectory, CLEAN_UPGRADE_SENTINEL);
  if (existsSync(sentinelPath)) {
    return { performed: false, removedProjects: false, removedDiscoveryDb: false };
  }

  let removedProjects = false;
  let removedDiscoveryDb = false;

  const projectsDir = join(options.dataDirectory, 'projects');
  if (existsSync(projectsDir)) {
    rmSync(projectsDir, { recursive: true, force: true });
    removedProjects = true;
  }

  for (const suffix of ['', '-wal', '-shm']) {
    const dbFile = join(options.dataDirectory, `discovery.sqlite${suffix}`);
    if (existsSync(dbFile)) {
      rmSync(dbFile, { force: true });
      if (suffix === '') removedDiscoveryDb = true;
    }
  }

  atomicJson(sentinelPath, {
    schemaVersion: 1,
    version: '0.5.2',
    resetAt: new Date().toISOString(),
    removedProjects,
    removedDiscoveryDb,
    preserved: ['secrets', 'profiles', 'session-snapshots', 'partitions'],
  });

  return { performed: true, removedProjects, removedDiscoveryDb };
}
