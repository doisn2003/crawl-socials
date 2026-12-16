import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLocalPrefilter, validateLocalPrefilterConfig } from '../src/domain/local-prefilter.js';
import { createOpportunityPipeline } from '../src/application/opportunity-pipeline.js';

const CAR_PREFILTER = {
  excludeTerms: [
    'hẻm ô tô',
    'lộ ô tô',
    'ô tô đỗ cửa',
    'sổ hồng riêng',
    'phòng ngủ',
    'bán đất',
    'cho thuê nhà',
    'tuyển tài xế',
    'xe máy điện',
  ],
  requireAnyTermsByPlatform: {
    threads: ['ô tô', 'xe hơi', '4 bánh', 'sedan', 'suv', 'mpv', 'vios', 'accent', 'cx5', 'xpander', 'crv', 'city', 'mazda'],
  },
  exemptIfContains: [
    'mua ô tô',
    'tư vấn mua xe ô tô',
    'mua xe hơi',
  ],
};

test('local prefilter drops real-estate/off-topic noise at zero cost while preserving real buyers via exemptIfContains', () => {
  const filter = createLocalPrefilter(CAR_PREFILTER);
  assert.equal(filter.active, true);

  // Real noise captured in baseline car run:
  assert.deepEqual(filter.evaluate('facebook', 'Bán nhà Quận 7 hẻm ô tô tránh nhau, 3 phòng ngủ, sổ hồng riêng 4.5 tỷ'), {
    keep: false,
    reason: 'EXCLUDE_TERM',
    matchedTerm: 'hẻm ô tô',
  });
  assert.deepEqual(filter.evaluate('threads', 'Đất nền lộ ô tô 7m giá rẻ đầu tư sinh lời'), {
    keep: false,
    reason: 'EXCLUDE_TERM',
    matchedTerm: 'lộ ô tô',
  });
  assert.deepEqual(filter.evaluate('threads', 'Lương 20 triệu một tháng tiết kiệm sao cho đủ sống ở Sài Gòn?'), {
    keep: false,
    reason: 'MISSING_REQUIRED_TERM',
  });
  // Facebook without threads-specific anchor requirement still keeps broad finance discussions unless excluded:
  assert.deepEqual(filter.evaluate('facebook', 'Lương 20 triệu nên vay ngân hàng không các bác?'), { keep: true });

  // Genuine car buyer who ALSO mentions house/parking is protected by exemptIfContains:
  assert.deepEqual(filter.evaluate('facebook', 'Nhà mình hẻm ô tô vào tận sân, đang muốn mua ô tô tầm 600 triệu cho gia đình đi Tết, xin tư vấn Vios hay Accent'), {
    keep: true,
  });
  // Threads post with car anchor passes:
  assert.deepEqual(filter.evaluate('threads', 'Tài chính 650tr nên chọn CX5 cũ hay Xpander mới cho nhà 5 người?'), {
    keep: true,
  });
});

test('local prefilter enforces Unicode word boundaries so short terms never match substrings', () => {
  const filter = createLocalPrefilter({ excludeTerms: ['đất', 'xe máy'] });
  assert.equal(filter.evaluate('facebook', 'Đặt cọc mua xe ô tô Toyota Vios').keep, true);
  assert.equal(filter.evaluate('facebook', 'Bán đất mặt tiền đường lớn').keep, false);
  assert.equal(filter.evaluate('threads', 'Có nên mua xe máy đi làm không?').keep, false);
});

test('validateLocalPrefilterConfig rejects unknown fields, oversized lists, and control characters', () => {
  assert.throws(() => validateLocalPrefilterConfig({ badKey: [] }), /LOCAL_PREFILTER_INVALID/);
  assert.throws(() => validateLocalPrefilterConfig({ excludeTerms: ['ok\u0000bad'] }), /LOCAL_PREFILTER_INVALID/);
  assert.throws(() => validateLocalPrefilterConfig({ excludeTerms: Array.from({ length: 101 }, (_, i) => `t${i}`) }), /LOCAL_PREFILTER_INVALID/);
  assert.throws(() => validateLocalPrefilterConfig({ requireAnyTermsByPlatform: { tiktok: ['a'] } }), /LOCAL_PREFILTER_INVALID/);
});

test('opportunity-pipeline applies local-prefilter.json BEFORE rawCap counting and AI classification queue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'csd-local-prefilter-pipe-'));
  try {
    mkdirSync(join(dir, 'opportunity'), { recursive: true });
    writeFileSync(join(dir, 'opportunity', 'local-prefilter.json'), JSON.stringify({ schemaVersion: 1, ...CAR_PREFILTER }));
    const pipeline = await createOpportunityPipeline({
      directory: dir,
      runId: 'crawl-33333333-3333-4333-8333-333333333333',
      config: {
        enabled: true,
        filterMode: 'OFF',
        languageScope: 'VIETNAMESE',
        timeRange: 'ALL',
        prompt: 'Tìm người hỏi mua ô tô',
        brandContext: '',
        totalTarget: 10,
        rawCap: 10,
        budgetUsd: 0,
        commentsEnabled: false,
      },
      platforms: ['facebook', 'threads'],
      seedQueries: ['mua ô tô'],
      collectConversation: async () => ({}),
    });
    try {
      await pipeline.ingestRows('threads', [
        { post_id: 'th-noise-1', text: 'Bán nhà hẻm ô tô sổ hồng riêng 4 tỷ', post_url: 'https://www.threads.com/@a/post/1', query: 'ô tô' },
        { post_id: 'th-noise-2', text: 'Lương 20 triệu một tháng ở Hà Nội đủ tiêu không?', post_url: 'https://www.threads.com/@a/post/2', query: 'lương 20 triệu' },
        { post_id: 'th-real-1', text: 'Tài chính 600tr tư vấn mua ô tô Vios hay Accent đi Tết', post_url: 'https://www.threads.com/@a/post/3', query: 'mua ô tô' },
      ], { method: 'SEARCH' });
      await pipeline.ingestRows('facebook', [
        { post_id: 'fb-noise-1', text: 'Chính chủ bán đất lộ ô tô 2 chiều giá tốt', post_url: 'https://www.facebook.com/posts/1', query: 'ô tô' },
        { post_id: 'fb-real-1', text: 'Em đang tìm mua xe hơi 7 chỗ tầm 700tr, bác nào chạy Xpander cho xin review', post_url: 'https://www.facebook.com/posts/2', query: 'mua xe hơi' },
      ], { method: 'SEARCH' });

      const progress = pipeline.progress();
      // Only the 2 genuine posts entered raw store; 3 noise posts were dropped at $0 without touching rawCap!
      assert.equal(progress.counts.raw, 2);
      assert.equal(progress.byPlatform.threads.raw, 1);
      assert.equal(progress.byPlatform.facebook.raw, 1);

      const exported = await pipeline.results() as { local_prefilter_stats?: { droppedTotal: number; droppedByPlatform: { facebook: number; threads: number } } };
      assert.equal(exported.local_prefilter_stats?.droppedTotal, 3);
      assert.equal(exported.local_prefilter_stats?.droppedByPlatform.threads, 2);
      assert.equal(exported.local_prefilter_stats?.droppedByPlatform.facebook, 1);
    } finally {
      await pipeline.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
