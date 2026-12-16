import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createOpportunityPipeline } from '../src/application/opportunity-pipeline.js';
import { createProductionService } from '../src/application/production-service.js';
import { withFilterPolicy } from '../src/application/filter-policy.js';
import { literalCampaign } from '../src/application/compile-campaign.js';
import { ModelGatewayError } from '../src/application/ports/model-gateway.js';
import { unassessedGateway } from '../src/application/filter-policy.js';
import type { OpportunityConfig } from '../src/shared/production-api.js';

const baseConfig = (overrides: Partial<OpportunityConfig> = {}): OpportunityConfig => ({
  enabled: true,
  filterMode: 'OFF',
  languageScope: 'VIETNAMESE',
  timeRange: 'ALL',
  prompt: 'Tìm người hỏi mua ô tô',
  brandContext: '',
  totalTarget: 100,
  rawCap: 100,
  budgetUsd: 0,
  commentsEnabled: false,
  ...overrides,
});

const makeRows = (platform: 'facebook' | 'threads', start: number, count: number) =>
  Array.from({ length: count }, (_, idx) => {
    const id = String(start + idx);
    return {
      post_id: `${platform}-${id}`,
      text: `Cần tư vấn mua xe ô tô tầm 600 triệu #${id}`,
      post_url: platform === 'facebook' ? `https://www.facebook.com/posts/${id}` : `https://www.threads.com/@user/post/${id}`,
      query: 'mua ô tô cũ',
      collected_at: '2026-12-16T08:00:00.000Z',
      published_at: '2026-12-15T08:00:00.000Z',
    };
  });

test('platform soft raw cap pauses a runaway platform at 65% while letting the other platform collect, then unlocks on markPlatformDiscoveryDone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'csd-platform-fairness-'));
  try {
    const pipeline = await createOpportunityPipeline({
      directory: dir,
      runId: 'crawl-11111111-1111-4111-8111-111111111111',
      config: baseConfig({ rawCap: 100, totalTarget: 100 }),
      platforms: ['facebook', 'threads'],
      seedQueries: ['mua ô tô cũ'],
      collectConversation: async () => ({}),
    });
    try {
      // Threads ingests 65 posts (65% of rawCap=100) while Facebook has only 10.
      await pipeline.ingestRows('threads', makeRows('threads', 1, 65), { method: 'SEARCH' });
      await pipeline.ingestRows('facebook', makeRows('facebook', 1, 10), { method: 'SEARCH' });

      assert.equal(pipeline.discoveryStopReason('threads'), 'RAW_PLATFORM_SOFT_CAP_REACHED');
      assert.equal(pipeline.discoveryStopReason('facebook'), null);

      // Once Facebook finishes early, soft cap unlocks so Threads can use the remaining 25 raw slots.
      pipeline.markPlatformDiscoveryDone('facebook');
      assert.equal(pipeline.discoveryStopReason('threads'), null);

      await pipeline.ingestRows('threads', makeRows('threads', 66, 25), { method: 'SEARCH' });
      assert.equal(pipeline.discoveryStopReason('threads'), 'RAW_BUDGET_REACHED');
    } finally {
      await pipeline.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('single-platform campaign is never restricted by the multi-platform soft cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'csd-single-platform-'));
  try {
    const pipeline = await createOpportunityPipeline({
      directory: dir,
      runId: 'crawl-22222222-2222-4222-8222-222222222222',
      config: baseConfig({ rawCap: 100, totalTarget: 100 }),
      platforms: ['threads'],
      seedQueries: ['mua ô tô cũ'],
      collectConversation: async () => ({}),
    });
    try {
      await pipeline.ingestRows('threads', makeRows('threads', 1, 80), { method: 'SEARCH' });
      assert.equal(pipeline.discoveryStopReason('threads'), null);
      await pipeline.ingestRows('threads', makeRows('threads', 81, 20), { method: 'SEARCH' });
      assert.equal(pipeline.discoveryStopReason('threads'), 'RAW_BUDGET_REACHED');
    } finally {
      await pipeline.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('production-service distributes queries across 2 FB accounts (Core+Shard) and triggers elastic overflow for soft-capped Threads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'csd-service-fairness-'));
  try {
    const accountBinding = { status: 'UNVERIFIED' as const, accountId: null, revision: 0 as const };
    const profiles = [
      { id: 'csd-11111111-1111-4111-8111-111111111111', label: 'FB 1', platform: 'facebook' as const, createdAt: '2026-12-01T00:00:00Z', accountBinding, open: false, persistenceError: null },
      { id: 'csd-22222222-2222-4222-8222-222222222222', label: 'FB 2', platform: 'facebook' as const, createdAt: '2026-12-01T00:00:00Z', accountBinding, open: false, persistenceError: null },
      { id: 'csd-33333333-3333-4333-8333-333333333333', label: 'Threads 1', platform: 'threads' as const, createdAt: '2026-12-01T00:00:00Z', accountBinding, open: false, persistenceError: null },
    ];
    const seenQueriesByProfile = new Map<string, string[]>();
    const collectCalls = new Map<string, number>();
    let releaseFb!: () => void;
    const threadsSoftCapped = new Promise<void>(resolve => { releaseFb = resolve; });

    const service = createProductionService({
      directory: dir,
      version: '0.4.0-test',
      watchAfterDiscovery: false,
      host: {
        list: async () => profiles,
        sessionStatus: async () => true,
        create: async () => { throw Error('UNEXPECTED'); },
        openLogin: async () => {},
      },
      collectConversation: async () => ({}),
      collect: async input => {
        const count = (collectCalls.get(input.profileId) ?? 0) + 1;
        collectCalls.set(input.profileId, count);
        if (count === 1) seenQueriesByProfile.set(input.profileId, [...(input.config.queries as string[])]);

        if (input.platform === 'threads') {
          if (count === 1) {
            await input.onRecords?.(makeRows('threads', 1, 65), { method: 'SEARCH' });
            const stop = input.collectionLimitReason?.() ?? 'QUERY_BUDGET_COMPLETE';
            assert.equal(stop, 'RAW_PLATFORM_SOFT_CAP_REACHED');
            releaseFb();
            return { stop_reason: stop, summary: { unique: 65 }, session_flush: 'OK' };
          }
          // Second pass (elastic overflow after FB exhausted early).
          assert.equal(input.resume, true);
          await input.onRecords?.(makeRows('threads', 66, 25), { method: 'SEARCH' });
          return { stop_reason: input.collectionLimitReason?.() ?? 'RAW_BUDGET_REACHED', summary: { unique: 90 }, session_flush: 'OK' };
        }
        // Hold FB active until Threads hits its 65% soft cap, then exhaust with 5 posts each.
        await threadsSoftCapped;
        const offset = input.profileId.includes('1111') ? 1 : 6;
        await input.onRecords?.(makeRows('facebook', offset, 5), { method: 'SEARCH' });
        return { stop_reason: 'SOURCE_EXHAUSTED', summary: { unique: 5 }, session_flush: 'OK' };
      },
    });

    const queries = Array.from({ length: 100 }, (_, i) => `từ khóa ô tô ${i + 1}`);
    service.saveConfig({
      schemaVersion: 2,
      keywords: queries,
      minimumPosts: 100,
      performance: 'BALANCED',
      opportunity: baseConfig({ rawCap: 100, totalTarget: 100 }),
    });

    await service.start({
      profiles: profiles.map(p => ({ platform: p.platform, profileId: p.id })),
    });
    await service.settled();

    // Verify FB multi-account distribution: Top 25 core (ceil(25% of 100)) shared + 75 sharded -> 63 & 62 queries.
    const fb1 = seenQueriesByProfile.get(profiles[0]!.id)!;
    const fb2 = seenQueriesByProfile.get(profiles[1]!.id)!;
    assert.deepEqual(fb1.slice(0, 25), queries.slice(0, 25));
    assert.deepEqual(fb2.slice(0, 25), queries.slice(0, 25));
    assert.equal(fb1.length + fb2.length, 25 * 2 + 75);
    assert.equal(new Set([...fb1, ...fb2]).size, 100);

    // Verify Threads ran twice: stopped at soft cap (65), then resumed via elastic overflow after FB finished (total 100).
    assert.equal(collectCalls.get(profiles[2]!.id), 2);
    const state = await service.getState();
    assert.notEqual(state.run?.state, 'FAILED');
    assert.equal(state.run?.opportunity?.counts.raw, 100);
    await service.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WEEKLY_CREDITS_EXHAUSTED halts discovery immediately on both platforms even in rebuild mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'csd-weekly-stop-'));
  try {
    const campaign = withFilterPolicy(literalCampaign({
      prompt: 'Tìm quán cafe học bài yên tĩnh',
      seed_queries: ['tìm quán cafe học bài'],
      languages: ['vi'],
      suitable_target: 500,
      raw_cap: 500_000,
      model_usd: 30,
    }), 'STANDARD');
    const pipeline = await createOpportunityPipeline({
      directory: dir,
      runId: campaign.campaign_id,
      campaign,
      config: baseConfig({ filterMode: 'STANDARD', prompt: campaign.prompt, totalTarget: 500, rawCap: 500_000, budgetUsd: 30 }),
      platforms: ['facebook', 'threads'],
      collectConversation: async () => ({}),
      gateway: {
        ...unassessedGateway,
        generateJson: async () => { throw new ModelGatewayError('WEEKLY_CREDITS_EXHAUSTED'); },
      },
    });
    try {
      await pipeline.ingestRows('threads', [{ post_id: 'th-1', text: 'Mình đang cần tìm quán cafe yên tĩnh để học bài và chạy deadline ở Hà Nội ạ' }], { method: 'SEARCH' });
      await pipeline.drain();
      assert.equal(pipeline.progress().phase, 'MODEL_PAUSED');
      assert.equal(pipeline.progress().lastError, 'WEEKLY_CREDITS_EXHAUSTED');
      assert.equal(pipeline.discoveryStopReason('threads'), 'WEEKLY_CREDITS_EXHAUSTED');
      assert.equal(pipeline.discoveryStopReason('facebook'), 'WEEKLY_CREDITS_EXHAUSTED');
    } finally {
      await pipeline.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('balanced AI classification claims Facebook and Threads posts alternately even when Threads floods the backlog', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'csd-balanced-claim-'));
  try {
    const campaign = withFilterPolicy(literalCampaign({
      prompt: 'Tìm quán cafe học bài yên tĩnh',
      seed_queries: ['tìm quán cafe học bài'],
      languages: ['vi'],
      suitable_target: 100,
      raw_cap: 500_000,
      model_usd: 30,
    }), 'CONSISTENT');
    const seenBatchPlatforms: string[][] = [];
    const pipeline = await createOpportunityPipeline({
      directory: dir,
      runId: campaign.campaign_id,
      campaign,
      config: baseConfig({ filterMode: 'CONSISTENT', prompt: campaign.prompt, totalTarget: 100, rawCap: 500_000, budgetUsd: 30 }),
      platforms: ['facebook', 'threads'],
      collectConversation: async () => ({}),
      gateway: {
        ...unassessedGateway,
        generateJson: async req => {
          const posts = (req.input as { posts: Array<{ i: number; spans: Array<{ text: string }> }> }).posts;
          seenBatchPlatforms.push(posts.map(p => (p.spans[0]?.text.includes('[FB]') ? 'facebook' : 'threads')));
          return {
            value: posts.map(p => ({ i: p.i, t: 'R', g: 'E', u: 'C', a: 'C', p: 'N', tm: 'C', o: ['D'], s: 'Khách tìm quán cafe', e: [0] })),
            model: 'mock',
            model_version: 'mock-v1',
            request_hash: 'h',
            invocation_id: 'inv',
            cache_hit: false,
            elapsed_ms: 1,
            usage: null,
            cost_usd: 0,
            unmetered_cost_upper_usd: 0,
            price: { input_per_million: 0.25, output_per_million: 1.5, cached_input_per_million: 0.025, observed_at: '2026-10-30', source: 'fixture' },
          };
        },
      },
    });
    try {
      // Flood 12 Threads posts first, then 4 Facebook posts — first batch of 8 MUST include both platforms (4 FB + 4 Threads).
      await pipeline.ingestRows('threads', Array.from({ length: 12 }, (_, i) => ({
        post_id: `th-${i + 1}`,
        text: `Mình đang cần tìm quán cafe yên tĩnh chạy deadline ở Hà Nội [TH] #${i + 1}`,
      })), { method: 'SEARCH' });
      await pipeline.ingestRows('facebook', Array.from({ length: 4 }, (_, i) => ({
        post_id: `fb-${i + 1}`,
        text: `Mình đang muốn tìm quán cafe yên tĩnh học bài ở Hà Nội [FB] #${i + 1}`,
      })), { method: 'SEARCH' });
      await pipeline.drain();
      assert.ok(seenBatchPlatforms.length >= 2);
      const firstBatch = seenBatchPlatforms[0]!;
      assert.equal(firstBatch.filter(p => p === 'facebook').length, 4);
      assert.equal(firstBatch.filter(p => p === 'threads').length, 4);
    } finally {
      await pipeline.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
