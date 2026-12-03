import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COLLECTION_TIME_RANGES,
  DEFAULT_TIME_RANGE,
  formatTimeRangePreview,
  isCollectionTimeRange,
  isWithinTimeRange,
  resolveTimeRangeWindow,
  timeRangeAtIndex,
  timeRangeIndex,
} from '../src/shared/time-range.js';
import { parseOpportunityConfig, parseUserConfig } from '../src/infrastructure/config/user-config.js';
import { createProductionService, type CollectorInput } from '../src/application/production-service.js';

test('time range options cover all 7 stops with ALL as default', () => {
  assert.deepEqual([...COLLECTION_TIME_RANGES], ['1W', '1M', '3M', '6M', '12M', '24M', 'ALL']);
  assert.equal(DEFAULT_TIME_RANGE, 'ALL');
  assert.equal(timeRangeIndex(undefined), 6);
  assert.equal(timeRangeIndex('ALL'), 6);
  assert.equal(timeRangeAtIndex(0), '1W');
  assert.equal(timeRangeAtIndex(2), '3M');
  assert.equal(timeRangeAtIndex(6), 'ALL');
  assert.equal(timeRangeAtIndex(-5), '1W');
  assert.equal(timeRangeAtIndex(99), 'ALL');
  assert.equal(isCollectionTimeRange('3M'), true);
  assert.equal(isCollectionTimeRange('9M'), false);
});

test('resolveTimeRangeWindow computes local calendar boundaries accurately', () => {
  const dec4 = new Date(2026, 11, 4, 14, 30, 0, 0); // 04/12/2026 14:30 local
  assert.equal(resolveTimeRangeWindow('ALL', dec4), null);
  assert.equal(resolveTimeRangeWindow(undefined, dec4), null);

  const oneYear = resolveTimeRangeWindow('12M', dec4)!;
  const oneYearStart = new Date(oneYear.after);
  assert.equal(oneYearStart.getFullYear(), 2025);
  assert.equal(oneYearStart.getMonth(), 11);
  assert.equal(oneYearStart.getDate(), 4);
  assert.equal(oneYearStart.getHours(), 0);
  assert.equal(oneYear.before, dec4.toISOString());
  assert.match(formatTimeRangePreview('12M', dec4), /12 tháng gần đây · 04\/12\/2025 – 04\/12\/2026/);

  const threeMonths = resolveTimeRangeWindow('3M', dec4)!;
  const threeMonthsStart = new Date(threeMonths.after);
  assert.equal(threeMonthsStart.getFullYear(), 2026);
  assert.equal(threeMonthsStart.getMonth(), 8); // September
  assert.equal(threeMonthsStart.getDate(), 4);

  const oneWeek = resolveTimeRangeWindow('1W', dec4)!;
  const oneWeekStart = new Date(oneWeek.after);
  assert.equal(oneWeekStart.getFullYear(), 2026);
  assert.equal(oneWeekStart.getMonth(), 10); // November
  assert.equal(oneWeekStart.getDate(), 27);

  // Month-end clamping: 31/03/2026 minus 1 month -> 28/02/2026
  const mar31 = new Date(2026, 2, 31, 9, 0, 0, 0);
  const oneMonthStart = new Date(resolveTimeRangeWindow('1M', mar31)!.after);
  assert.equal(oneMonthStart.getFullYear(), 2026);
  assert.equal(oneMonthStart.getMonth(), 1);
  assert.equal(oneMonthStart.getDate(), 28);

  // Leap year clamping: 29/02/2024 minus 12 months -> 28/02/2023
  const leap = new Date(2024, 1, 29, 9, 0, 0, 0);
  const prevYearStart = new Date(resolveTimeRangeWindow('12M', leap)!.after);
  assert.equal(prevYearStart.getFullYear(), 2023);
  assert.equal(prevYearStart.getMonth(), 1);
  assert.equal(prevYearStart.getDate(), 28);
});

test('isWithinTimeRange filters out-of-range posts and preserves posts with missing dates', () => {
  const window = { after: '2026-09-04T00:00:00.000Z', before: '2026-12-04T12:00:00.000Z' };
  assert.equal(isWithinTimeRange('2026-10-15T08:00:00.000Z', window), true);
  assert.equal(isWithinTimeRange('2026-09-04T00:00:00.000Z', window), true);
  assert.equal(isWithinTimeRange('2026-12-04T12:00:00.000Z', window), true);
  assert.equal(isWithinTimeRange('2026-09-03T23:59:59.000Z', window), false);
  assert.equal(isWithinTimeRange('2026-12-04T12:00:01.000Z', window), false);
  // Missing or unparseable dates are kept per product decision
  assert.equal(isWithinTimeRange(null, window), true);
  assert.equal(isWithinTimeRange(undefined, window), true);
  assert.equal(isWithinTimeRange('', window), true);
  assert.equal(isWithinTimeRange('not-a-date', window), true);
  // No window keeps everything
  assert.equal(isWithinTimeRange('2020-01-01T00:00:00.000Z', null), true);
});

test('user-config accepts optional timeRange and rejects invalid values', () => {
  const base = {
    enabled: true,
    filterMode: 'STANDARD',
    prompt: 'Tìm quán cafe đẹp',
    brandContext: '',
    totalTarget: 100,
    rawCap: 500,
    budgetUsd: 1,
    commentsEnabled: false,
  };
  assert.equal(parseOpportunityConfig(base).timeRange, undefined);
  assert.equal(parseOpportunityConfig({ ...base, timeRange: '3M' }).timeRange, '3M');
  assert.throws(() => parseOpportunityConfig({ ...base, timeRange: '5M' }), /CONFIG_INVALID/);
  const full = parseUserConfig({
    schemaVersion: 2,
    keywords: ['cafe'],
    minimumPosts: 100,
    opportunity: { ...base, timeRange: '6M' },
  });
  assert.equal(full.opportunity?.timeRange, '6M');
});

test('production service passes frozen publishedAfter/publishedBefore to collectors and prioritizes recent on Threads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'csd-time-range-service-'));
  const captured: CollectorInput[] = [];
  const profiles = [
    { id: 'csd-00000000-0000-4000-8000-000000000001', label: 'FB', platform: 'facebook' as const, createdAt: '2026-01-01T00:00:00.000Z', accountBinding: { status: 'UNVERIFIED' as const, accountId: null, revision: 0 as const }, open: false, persistenceError: null },
    { id: 'csd-00000000-0000-4000-8000-000000000002', label: 'TH', platform: 'threads' as const, createdAt: '2026-01-01T00:00:00.000Z', accountBinding: { status: 'UNVERIFIED' as const, accountId: null, revision: 0 as const }, open: false, persistenceError: null },
  ];
  try {
    const service = createProductionService({
      directory: dir,
      version: '0.4.0-test',
      host: {
        list: async () => profiles,
        sessionStatus: async () => true,
        create: async () => { throw Error('UNEXPECTED'); },
        openLogin: async () => {},
      },
      async collect(value) {
        captured.push(value);
        return { stop_reason: 'SOURCE_EXHAUSTED', summary: { unique: 0 }, session_flush: 'OK' };
      },
      collectConversation: async () => ({}),
      watchAfterDiscovery: false,
    });
    service.saveConfig({
      schemaVersion: 2,
      keywords: ['quán cafe đẹp'],
      minimumPosts: 50,
      opportunity: {
        enabled: true,
        filterMode: 'OFF',
        prompt: '',
        brandContext: '',
        languageScope: 'VIETNAMESE',
        timeRange: '3M',
        totalTarget: 50,
        rawCap: 100,
        budgetUsd: 0,
        commentsEnabled: false,
      },
    });
    await service.start({
      profiles: [
        { platform: 'facebook', profileId: profiles[0]!.id },
        { platform: 'threads', profileId: profiles[1]!.id },
      ],
    });
    await service.settled();
    assert.equal(captured.length, 2);
    const fb = captured.find(c => c.platform === 'facebook')!;
    const th = captured.find(c => c.platform === 'threads')!;
    assert.equal(typeof fb.config.publishedAfter, 'string');
    assert.equal(typeof fb.config.publishedBefore, 'string');
    assert.equal(th.config.publishedAfter, fb.config.publishedAfter);
    assert.equal(th.config.publishedBefore, fb.config.publishedBefore);
    assert.deepEqual(th.config.modes, ['recent', 'top']);
    await service.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
