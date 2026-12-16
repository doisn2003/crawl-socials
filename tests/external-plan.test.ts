import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProductionService, type ProductionHost } from '../src/application/production-service.js';
import type { ModelGateway } from '../src/application/ports/model-gateway.js';

function fakeHost(): ProductionHost {
  const profiles = [
    { id: 'csd-11111111-1111-4111-8111-111111111111', label: 'FindLink Facebook', platform: 'facebook' as const, createdAt: '2026-01-01T00:00:00.000Z', accountBinding: { status: 'UNVERIFIED' as const, accountId: null, revision: 0 as const }, open: false, persistenceError: null },
    { id: 'csd-22222222-2222-4222-8222-222222222222', label: 'FindLink Threads', platform: 'threads' as const, createdAt: '2026-01-01T00:00:00.000Z', accountBinding: { status: 'UNVERIFIED' as const, accountId: null, revision: 0 as const }, open: false, persistenceError: null },
  ];
  return {
    async list() { return profiles; },
    async sessionStatus() { return true; },
    async create() { throw Error('UNEXPECTED_CREATE'); },
    async openLogin() {},
  };
}

const forbiddenGateway: ModelGateway = {
  async generateJson() { throw Error('NO_PAID_MODEL_CALL_ALLOWED'); },
  summary() {
    return {
      model: 'EXTERNAL_AI', budget_usd: 3, measured_cost_usd: 0, unmetered_cost_upper_usd: 0,
      reserved_usd: 0, remaining_usd: 3, billable_attempts: 0, cache_hits: 0,
      cost_basis: 'TOKEN_USAGE_AT_SNAPSHOT_LIST_PRICE_NOT_INVOICE',
    };
  },
};

test('importExternalPlan supports 300+ keywords, preserves UI config, and starts STANDARD with zero Gemini planner calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'findlink-ext-plan-'));
  const startedPlatforms: string[] = [];
  const service = createProductionService({
    directory: dir,
    version: '0.4.0-personal-test',
    host: fakeHost(),
    collectConversation: async () => ({}),
    createOpportunity: async value => {
      const { createOpportunityPipeline } = await import('../src/application/opportunity-pipeline.js');
      return createOpportunityPipeline({ ...value, gateway: forbiddenGateway });
    },
    async collect(value) {
      startedPlatforms.push(value.platform);
      return { stop_reason: 'TARGET_REACHED', session_flush: 'OK', summary: { unique: 0 } };
    },
  });

  try {
    service.saveConfig({
      schemaVersion: 2,
      filterPercent: 50,
      keywords: [],
      minimumPosts: 200,
      opportunity: {
        enabled: true,
        filterMode: 'STANDARD',
        languageScope: 'VIETNAMESE',
        timeRange: '3M',
        prompt: 'Cấu hình cũ',
        brandContext: '',
        totalTarget: 800,
        rawCap: 6000,
        budgetUsd: 3,
        commentsEnabled: false,
      },
    });

    const queries = [
      ...Array.from({ length: 320 }, (_, i) => ({ text: `mua xe pkl cu ${i + 1}`, family: 'REQUEST' as const })),
      { text: 'MUA XE PKL CU 1', family: 'BROAD' as const }, // duplicate (case-insensitive)
    ];

    const state = await service.importExternalPlan({
      sourceClient: 'antigravity',
      prompt: 'Tìm người có nhu cầu mua xe phân khối lớn cũ, mua xe lướt 150cc',
      topic: 'Nhu cầu mua xe PKL cũ và xe lướt 150cc',
      needs: ['Tìm mua xe R15 cũ', 'Tư vấn xe 150cc lướt'],
      inclusions: ['Hỏi mua xe PKL cũ hoặc 150cc lướt', 'So sánh dòng xe côn tay'],
      exclusions: ['Bài rao bán xe của showroom hoặc cá nhân pass xe'],
      ranking: {
        tier1Opportunities: ['DIRECT_NEED'],
        tier2Opportunities: ['DIRECT_NEED', 'DISCUSSION', 'LATENT_PROBLEM', 'PERSONAL_DESIRE'],
        separateAdjacent: true,
        notes: 'Tách bài lân cận xuống Tầng 4',
      },
      queries,
      autoStart: true,
    });

    await service.settled();

    assert.equal(state.config.keywords.length, 320);
    assert.equal(state.config.opportunity?.timeRange, '3M');
    assert.equal(state.config.opportunity?.totalTarget, 800);
    assert.equal(state.config.opportunity?.rawCap, 6000);
    assert.equal(state.config.opportunity?.filterMode, 'STANDARD');
    assert.ok(state.run?.id.startsWith('crawl-'));
    assert.deepEqual([...startedPlatforms].sort(), ['facebook', 'threads']);

    const prefFile = join(dir, 'collections', state.run!.id, 'opportunity', 'lead-ranking-preferences.json');
    assert.equal(existsSync(prefFile), true);
    const savedPrefs = JSON.parse(readFileSync(prefFile, 'utf8')) as { separateAdjacent: boolean; notes: string };
    assert.equal(savedPrefs.separateAdjacent, true);
    assert.equal(savedPrefs.notes, 'Tách bài lân cận xuống Tầng 4');
  } finally {
    await service.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importExternalPlan works in OFF mode and respects optional platforms restriction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'findlink-ext-off-'));
  const startedPlatforms: string[] = [];
  const service = createProductionService({
    directory: dir,
    version: '0.4.0-personal-test',
    host: fakeHost(),
    collectConversation: async () => ({}),
    async collect(value) {
      startedPlatforms.push(value.platform);
      return { stop_reason: 'TARGET_REACHED', session_flush: 'OK', summary: { unique: 0 } };
    },
  });

  try {
    service.saveConfig({
      schemaVersion: 2,
      filterPercent: 0,
      keywords: [],
      minimumPosts: 500,
      opportunity: {
        enabled: true,
        filterMode: 'OFF',
        languageScope: 'VIETNAMESE',
        timeRange: '1M',
        prompt: '',
        brandContext: '',
        totalTarget: 500,
        rawCap: 3000,
        budgetUsd: 0,
        commentsEnabled: false,
      },
    });

    const state = await service.importExternalPlan({
      queries: ['r15 cũ', 'cbr150 lướt', 'mt15 cũ'],
      platforms: ['threads'],
      autoStart: true,
    });
    await service.settled();

    assert.equal(state.config.opportunity?.filterMode, 'OFF');
    assert.equal(state.config.opportunity?.timeRange, '1M');
    assert.deepEqual(state.config.keywords, ['r15 cũ', 'cbr150 lướt', 'mt15 cũ']);
    assert.deepEqual(startedPlatforms, ['threads']);
  } finally {
    await service.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('modern STANDARD config saves with empty prompt, uiConfig overrides fresh legacy project, and RESOURCE_YIELD is STOPPED not FAILED', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'findlink-ext-live-ui-'));
  const observedConfigs: Array<{ platform: string; profileId: string; config: Record<string, unknown> }> = [];
  const service = createProductionService({
    directory: dir,
    version: '0.4.0-personal-test',
    host: fakeHost(),
    collectConversation: async () => ({}),
    createOpportunity: async value => {
      const { createOpportunityPipeline } = await import('../src/application/opportunity-pipeline.js');
      return createOpportunityPipeline({ ...value, gateway: forbiddenGateway });
    },
    async collect(value) {
      observedConfigs.push({ platform: value.platform, profileId: value.profileId, config: value.config });
      return { stop_reason: 'RESOURCE_YIELD', session_flush: 'OK', summary: { unique: 10 } };
    },
  });

  try {
    // 1. Fresh project can save modern STANDARD + 200 + 1W even while prompt is empty (for /findlink workflow)
    const saved = service.saveConfig({
      schemaVersion: 2,
      filterPercent: 50,
      keywords: [],
      minimumPosts: 1000,
      opportunity: {
        enabled: true,
        filterMode: 'STANDARD',
        languageScope: 'VIETNAMESE',
        timeRange: '1W',
        prompt: '',
        brandContext: '',
        totalTarget: 200,
        rawCap: 5000,
        budgetUsd: 3,
        commentsEnabled: false,
      },
    });
    assert.equal(saved.opportunity?.filterMode, 'STANDARD');
    assert.equal(saved.opportunity?.timeRange, '1W');
    assert.equal(saved.opportunity?.totalTarget, 200);

    // Manual Gemini prepareCampaign still refuses empty prompt before spending any money.
    await assert.rejects(() => service.prepareCampaign(), /CAMPAIGN_PROMPT_INVALID/);

    // 2. importExternalPlan honors live uiConfig + uiSelectedProfiles and always enables Opportunity v2 (PER_QUERY_V1 + publishedAfter)
    const state = await service.importExternalPlan(
      {
        sourceClient: 'antigravity',
        prompt: 'Tìm người hỏi mua ô tô trong 1 tuần',
        topic: 'Hỏi mua ô tô',
        queries: ['mua ô tô cũ', 'tư vấn mua xe 7 chỗ'],
        autoStart: true,
      },
      {
        uiConfig: {
          schemaVersion: 2,
          filterPercent: 50,
          keywords: [],
          minimumPosts: 1000,
          opportunity: {
            enabled: true,
            filterMode: 'STANDARD',
            languageScope: 'VIETNAMESE',
            timeRange: '1W',
            prompt: '',
            brandContext: '',
            totalTarget: 200,
            rawCap: 2000,
            budgetUsd: 3,
            commentsEnabled: false,
          },
        },
        uiSelectedProfiles: [{ platform: 'facebook', profileId: 'csd-11111111-1111-4111-8111-111111111111' }],
      },
    );
    await service.settled();

    assert.equal(state.config.opportunity?.filterMode, 'STANDARD');
    assert.equal(state.config.opportunity?.timeRange, '1W');
    assert.equal(state.config.opportunity?.totalTarget, 200);
    assert.equal(observedConfigs.length, 1);
    assert.equal(observedConfigs[0]!.platform, 'facebook');
    assert.equal(observedConfigs[0]!.config.queryTaskPolicy, 'PER_QUERY_V1');
    assert.equal(typeof observedConfigs[0]!.config.publishedAfter, 'string');

    // 3. RESOURCE_YIELD marks platform/run as STOPPED rather than red FAILED.
    const finished = await service.getState();
    assert.equal(finished.run?.state, 'STOPPED');
    assert.equal(finished.run?.platforms[0]?.state, 'STOPPED');
    assert.equal(finished.run?.platforms[0]?.reason, 'RESOURCE_YIELD');
  } finally {
    await service.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importExternalPlan sorts explicit priorities for Round 1, persists localPrefilter & distribution, and scores Round-1 queryPriority', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'findlink-ext-priority-'));
  const observedPriorities: Record<string, number> = {};
  const observedOrder: string[] = [];
  const service = createProductionService({
    directory: dir,
    version: '0.4.0-personal-test',
    host: fakeHost(),
    collectConversation: async () => ({}),
    createOpportunity: async value => {
      const { createOpportunityPipeline } = await import('../src/application/opportunity-pipeline.js');
      return createOpportunityPipeline({ ...value, gateway: forbiddenGateway });
    },
    async collect(value) {
      if (value.platform === 'facebook') {
        observedOrder.push(...(value.config.queries as string[]));
        for (const q of value.config.queries as string[]) {
          observedPriorities[q] = value.queryPriority?.(q) ?? 0;
        }
      }
      return { stop_reason: 'TARGET_REACHED', session_flush: 'OK', summary: { unique: 0 } };
    },
  });

  try {
    service.saveConfig({
      schemaVersion: 2,
      filterPercent: 50,
      keywords: [],
      minimumPosts: 200,
      opportunity: {
        enabled: true,
        filterMode: 'STANDARD',
        languageScope: 'VIETNAMESE',
        timeRange: '1W',
        prompt: '',
        brandContext: '',
        totalTarget: 200,
        rawCap: 5000,
        budgetUsd: 3,
        commentsEnabled: false,
      },
    });

    const state = await service.importExternalPlan({
      sourceClient: 'antigravity',
      prompt: 'Tìm người hỏi mua ô tô cũ mới',
      topic: 'Hỏi mua ô tô',
      queries: [
        { text: 'tâm sự nuôi ô tô', family: 'BROAD', platforms: ['facebook'], priority: 40 },
        { text: 'mua vios cũ', family: 'REQUEST', platforms: ['facebook', 'threads'], priority: 98 },
        { text: 'so sánh cx5 và crv', family: 'COMPARISON', platforms: ['facebook', 'threads'], priority: 85 },
      ],
      localPrefilter: {
        excludeTerms: ['hẻm ô tô', 'sổ hồng riêng'],
        requireAnyTermsByPlatform: { threads: ['ô tô', 'vios', 'cx5', 'crv'] },
        exemptIfContains: ['mua ô tô'],
      },
      distribution: { mode: 'CORE_SHARED_SHARDED', facebookCoreSharedCount: 40 },
      autoStart: true,
    });
    await service.settled();

    // Highest explicit priority sorted to the front for Top-40 Core & Round-1 execution.
    assert.deepEqual(observedOrder, ['mua vios cũ', 'so sánh cx5 và crv', 'tâm sự nuôi ô tô']);
    assert.ok(observedPriorities['mua vios cũ']! > observedPriorities['so sánh cx5 và crv']!);
    assert.ok(observedPriorities['so sánh cx5 và crv']! > observedPriorities['tâm sự nuôi ô tô']!);

    const oppDir = join(dir, 'collections', state.run!.id, 'opportunity');
    assert.equal(existsSync(join(oppDir, 'query-priorities.json')), true);
    assert.equal(existsSync(join(oppDir, 'local-prefilter.json')), true);
    assert.equal(existsSync(join(oppDir, 'query-distribution.json')), true);
  } finally {
    await service.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
