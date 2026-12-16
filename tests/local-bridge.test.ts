import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startLocalBridge } from '../src/main/local-bridge.js';
import type { ProductionState } from '../src/shared/production-api.js';
import type { ProjectWorkspaceState } from '../src/shared/projects.js';

function sampleProjects(): ProjectWorkspaceState {
  return {
    activeProjectId: 'proj-1',
    projects: [{ id: 'proj-1', name: 'Xe PKL Personal', avatar: null, createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z' }],
    user: null,
    backup: { configured: false, status: 'LOCAL', lastSyncAt: null, error: null },
  };
}

function sampleState(overrides: Partial<ProductionState> = {}): ProductionState {
  return {
    version: '0.4.0-personal',
    config: {
      schemaVersion: 2,
      filterPercent: 50,
      keywords: ['r15 cũ'],
      minimumPosts: 500,
      opportunity: {
        enabled: true, filterMode: 'STANDARD', languageScope: 'VIETNAMESE', timeRange: '3M',
        prompt: '', brandContext: '', totalTarget: 1000, rawCap: 5000, budgetUsd: 3, commentsEnabled: false,
      },
    },
    accounts: [
      { id: 'p-fb', label: 'FindLink Facebook', platform: 'facebook', authenticated: true, open: false, persistenceError: null },
      { id: 'p-th', label: 'FindLink Threads', platform: 'threads', authenticated: true, open: false, persistenceError: null },
    ],
    run: null,
    ...overrides,
  };
}

test('Local Control Bridge enforces auth/Origin security, handles context/start/busy, and cleans up descriptor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'findlink-bridge-'));
  let busy = false;
  let lastImport: unknown = null;
  let onStartedCalls = 0;

  const bridge = await startLocalBridge({
    userDataDirectory: dir,
    version: '0.4.0-personal',
    preferredPort: 0,
    isBusy: () => busy,
    getProjectState: sampleProjects,
    getProductionState: async () => sampleState(),
    importExternalPlan: async input => {
      lastImport = input;
      const body = input as { queries: string[]; autoStart?: boolean };
      return sampleState({
        config: { ...sampleState().config, keywords: body.queries },
        run: body.autoStart ? {
          id: 'crawl-22222222-2222-4222-8222-222222222222',
          state: 'RUNNING',
          startedAt: '2026-12-14T03:00:00.000Z',
          finishedAt: null,
          minimumPosts: 500,
          keywords: body.queries,
          outputDirectory: join(dir, 'out'),
          platforms: [{ platform: 'facebook', profileId: 'p-fb', state: 'RUNNING', count: 0, reason: null }],
          preview: [],
        } : null,
      });
    },
    stopRun: async () => sampleState(),
    onStarted: () => { onStartedCalls++; },
  });

  try {
    assert.equal(existsSync(bridge.descriptorFile), true);
    const descriptor = JSON.parse(readFileSync(bridge.descriptorFile, 'utf8')) as { port: number; token: string };
    assert.equal(descriptor.port, bridge.port);
    assert.equal(descriptor.token, bridge.token);

    const baseUrl = `http://127.0.0.1:${bridge.port}`;

    // 1. Missing or wrong token -> 401
    const unauth = await fetch(`${baseUrl}/local/health`);
    assert.equal(unauth.status, 401);

    // 2. Browser Origin header -> 403 (CSRF protection)
    const csrf = await fetch(`${baseUrl}/local/health`, {
      headers: { Authorization: `Bearer ${bridge.token}`, Origin: 'https://evil.example' },
    });
    assert.equal(csrf.status, 403);

    // 3. Valid context
    const ctxRes = await fetch(`${baseUrl}/local/context`, {
      headers: { Authorization: `Bearer ${bridge.token}` },
    });
    assert.equal(ctxRes.status, 200);
    const ctx = await ctxRes.json() as { ok: boolean; project: { name: string }; config: { filterMode: string; timeRange: string }; authenticatedPlatforms: string[] };
    assert.equal(ctx.ok, true);
    assert.equal(ctx.project.name, 'Xe PKL Personal');
    assert.equal(ctx.config.filterMode, 'STANDARD');
    assert.equal(ctx.config.timeRange, '3M');
    assert.deepEqual(ctx.authenticatedPlatforms, ['facebook', 'threads']);

    // 4. POST /local/start triggers importExternalPlan with autoStart=true
    const startRes = await fetch(`${baseUrl}/local/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridge.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queries: ['r15 v3 cũ', 'cbr150 lướt'], prompt: 'Mua xe lướt 150cc' }),
    });
    assert.equal(startRes.status, 200);
    const started = await startRes.json() as { ok: boolean; started: boolean; runId: string; keywordsCount: number };
    assert.equal(started.ok, true);
    assert.equal(started.started, true);
    assert.equal(started.runId, 'crawl-22222222-2222-4222-8222-222222222222');
    assert.equal(started.keywordsCount, 2);
    assert.equal(onStartedCalls, 1);
    assert.equal((lastImport as { autoStart: boolean }).autoStart, true);

    // 5. Busy project switch -> 409
    busy = true;
    const busyRes = await fetch(`${baseUrl}/local/context`, {
      headers: { Authorization: `Bearer ${bridge.token}` },
    });
    assert.equal(busyRes.status, 409);
  } finally {
    await bridge.close();
    assert.equal(existsSync(bridge.descriptorFile), false);
    rmSync(dir, { recursive: true, force: true });
  }
});
