import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ExcelJS from 'exceljs';
import { compareLeadRanks, computeDuplicateGroups, rankDecisionAttributes, validateLeadRankingPreferences } from '../src/domain/lead-ranking.js';
import { opportunityEvidenceDecision, opportunityPolicy, type OpportunityEvidence } from '../src/domain/opportunity-evidence.js';
import { withFilterPolicy } from '../src/application/filter-policy.js';
import { literalCampaign } from '../src/application/compile-campaign.js';
import { exportOpportunityWorkbook } from '../src/infrastructure/export/opportunity-workbook.js';
import type { ConversationSnapshot } from '../src/domain/conversation.js';

function makeSnapshot(id: string, rootId: string, text: string): ConversationSnapshot {
  const now = '2026-12-14T03:00:00.000Z';
  return {
    id,
    platform: 'threads',
    root_post_id: rootId,
    revision: 1,
    content_hash: '0'.repeat(64),
    observed_at: now,
    post: {
      entity_type: 'POST',
      entity_id: rootId,
      root_post_id: rootId,
      parent_id: null,
      author: { name: 'User', role: 'UNKNOWN' },
      text,
      published_at: now,
      permalink: `https://www.threads.com/@user/post/${rootId}`,
      observed_at: now,
      source: { kind: 'PROFILE' },
      media: [],
      content_hash: '0'.repeat(64),
    },
    comments: [],
    spans: [{ id: `post:${rootId}:0`, entity_type: 'POST', entity_id: rootId, start: 0, end: text.length, text }],
    coverage: { status: 'NOT_ATTEMPTED', observed_count: 0, pages: 0, stop_reason: null },
  };
}

test('STANDARD policy retains natural PROVIDER and PAST posts while blocking promotion=YES', () => {
  const base: OpportunityEvidence = {
    i: 0, topic: 'RELATED', promotion: 'NO', actor: 'PROVIDER', opportunities: ['DISCUSSION'],
    usefulness: 'CONCRETE', goal_fit: 'RELATED', hard: 'PASS', time: 'PAST',
    ev: [0], why: 'Cò xe đăng bài thảo luận tự nhiên hoặc nhu cầu cũ có thể vào bình luận seeding.', flags: [],
  };
  assert.equal(opportunityPolicy('STANDARD', base).classification, 'SUITABLE');
  assert.equal(opportunityPolicy('STANDARD', { ...base, promotion: 'YES' }).classification, 'NOT_SUITABLE');
});

test('rankDecisionAttributes separates 4 tiers including ADJACENT in Tier 4 and respects AI Desktop preferences', () => {
  const hot = rankDecisionAttributes({
    topic_relation: 'RELATED', goal_fit: 'EXACT', usefulness: 'CONCRETE',
    opportunity_types: 'DIRECT_NEED', actor: 'CONSUMER', temporal_status: 'CURRENT',
  })!;
  const warm = rankDecisionAttributes({
    topic_relation: 'RELATED', goal_fit: 'RELATED', usefulness: 'CONCRETE',
    opportunity_types: 'DISCUSSION', actor: 'CONSUMER', temporal_status: 'UNBOUNDED',
  })!;
  const expanded = rankDecisionAttributes({
    topic_relation: 'RELATED', goal_fit: 'RELATED', usefulness: 'POSSIBLE',
    opportunity_types: 'EXPERIENCE', actor: 'PROVIDER', temporal_status: 'PAST',
  })!;
  const adjacent = rankDecisionAttributes({
    topic_relation: 'ADJACENT', goal_fit: 'EXACT', usefulness: 'CONCRETE',
    opportunity_types: 'DIRECT_NEED', actor: 'CONSUMER', temporal_status: 'CURRENT',
  })!;

  assert.equal(hot.tier, 'TIER_1_HOT');
  assert.equal(warm.tier, 'TIER_2_WARM');
  assert.equal(expanded.tier, 'TIER_3_EXPANDED');
  assert.equal(adjacent.tier, 'TIER_4_ADJACENT');
  assert.ok(compareLeadRanks(hot, warm) < 0);
  assert.ok(compareLeadRanks(warm, expanded) < 0);
  assert.ok(compareLeadRanks(expanded, adjacent) < 0);

  // Desktop AI can elevate DISCUSSION to Tier 1 when campaign focuses on consultative comparisons.
  const custom = validateLeadRankingPreferences({
    tier1Opportunities: ['DIRECT_NEED', 'DISCUSSION'],
    opportunityBonuses: { DISCUSSION: 15 },
    separateAdjacent: true,
    notes: 'Ưu tiên cả bài hỏi so sánh lên Tầng 1',
  });
  const elevatedDiscussion = rankDecisionAttributes({
    topic_relation: 'RELATED', goal_fit: 'EXACT', usefulness: 'CONCRETE',
    opportunity_types: 'DISCUSSION', actor: 'CONSUMER', temporal_status: 'CURRENT',
  }, custom)!;
  assert.equal(elevatedDiscussion.tier, 'TIER_1_HOT');
});

test('exportOpportunityWorkbook sorts SUITABLE rows Tier 1 -> Tier 4 (ADJACENT) and writes 8-axis columns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'findlink-rank-xlsx-'));
  try {
    const campaign = withFilterPolicy(literalCampaign({
      campaign_id: 'crawl-11111111-1111-4111-8111-111111111111',
      prompt: 'Tìm người mua xe phân khối lớn cũ, xe lướt 150cc',
      seed_queries: ['mua r15 cũ', 'xe 150cc lướt'],
      languages: ['vi'],
    }), 'STANDARD');

    const sAdj = makeSnapshot('snap-adj', 'root-adj', 'Mình đang tìm hiểu bằng lái A2 để sau này chơi xe.');
    const sWarm = makeSnapshot('snap-warm', 'root-warm', 'Tầm 50 triệu nên chọn R15 v3 cũ hay CBR150 lướt anh em nhỉ?');
    const sHot = makeSnapshot('snap-hot', 'root-hot', 'Mình cần tìm mua xe R15 v3 lướt ở Hà Nội, tài chính 45 triệu.');

    const dAdj = {
      ...opportunityEvidenceDecision(campaign, sAdj, {
        i: 0, topic: 'ADJACENT', promotion: 'NO', actor: 'CONSUMER', opportunities: ['DISCUSSION'],
        usefulness: 'CONCRETE', goal_fit: 'RELATED', hard: 'PASS', time: 'UNBOUNDED',
        ev: [0], why: 'Hỏi bằng lái A2 liên quan lân cận.', flags: [],
      }, 'gemini-3.1-flash-lite'),
      id: 'dec-adj', platform: 'threads' as const, root_post_id: 'root-adj', created_at: '2026-12-14T03:01:00.000Z',
    };
    const dWarm = {
      ...opportunityEvidenceDecision(campaign, sWarm, {
        i: 0, topic: 'RELATED', promotion: 'NO', actor: 'CONSUMER', opportunities: ['DISCUSSION'],
        usefulness: 'CONCRETE', goal_fit: 'RELATED', hard: 'PASS', time: 'UNBOUNDED',
        ev: [0], why: 'So sánh R15 v3 cũ và CBR150 lướt.', flags: [],
      }, 'gemini-3.1-flash-lite'),
      id: 'dec-warm', platform: 'threads' as const, root_post_id: 'root-warm', created_at: '2026-12-14T03:02:00.000Z',
    };
    const dHot = {
      ...opportunityEvidenceDecision(campaign, sHot, {
        i: 0, topic: 'RELATED', promotion: 'NO', actor: 'CONSUMER', opportunities: ['DIRECT_NEED'],
        usefulness: 'CONCRETE', goal_fit: 'EXACT', hard: 'PASS', time: 'CURRENT',
        ev: [0], why: 'Nhu cầu mua xe R15 v3 lướt trực tiếp.', flags: [],
      }, 'gemini-3.1-flash-lite'),
      id: 'dec-hot', platform: 'threads' as const, root_post_id: 'root-hot', created_at: '2026-12-14T03:03:00.000Z',
    };

    const xlsxPath = join(dir, 'ranked.xlsx');
    await exportOpportunityWorkbook(xlsxPath, {
      campaign,
      progress: {},
      cost: {},
      snapshots: [sAdj, sWarm, sHot],
      decisions: [dAdj, dWarm, dHot],
      conversations: [
        { snapshot: sAdj, decision: dAdj, stale: false },
        { snapshot: sWarm, decision: dWarm, stale: false },
        { snapshot: sHot, decision: dHot, stale: false },
      ],
    });

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(xlsxPath);
    const sheet = wb.getWorksheet('Conversations')!;
    const headers = (sheet.getRow(1).values as unknown[]).slice(1);
    assert.ok(headers.includes('lead_tier'));
    assert.ok(headers.includes('lead_score'));
    assert.ok(headers.includes('topic_relation'));

    const rootIdx = headers.indexOf('root_post_id') + 1;
    const tierIdx = headers.indexOf('lead_tier') + 1;
    assert.equal(sheet.getRow(2).getCell(rootIdx).value, 'root-hot');
    assert.equal(sheet.getRow(2).getCell(tierIdx).value, 'TIER_1_HOT');
    assert.equal(sheet.getRow(3).getCell(rootIdx).value, 'root-warm');
    assert.equal(sheet.getRow(3).getCell(tierIdx).value, 'TIER_2_WARM');
    assert.equal(sheet.getRow(4).getCell(rootIdx).value, 'root-adj');
    assert.equal(sheet.getRow(4).getCell(tierIdx).value, 'TIER_4_ADJACENT');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeDuplicateGroups tags cross-group reposts without deleting them and workbook appends duplicate columns at end', async () => {
  const repeated = 'Mình cần tìm mua ô tô cũ tầm 550 triệu số tự động cho gia đình 4 người ở Hà Nội, ưu tiên xe Nhật ít hỏng vặt.';
  const groups = computeDuplicateGroups([
    { id: 'p1', text: repeated },
    { id: 'p2', text: 'Bài ngắn thôi' },
    { id: 'p3', text: '  MÌNH CẦN TÌM MUA Ô TÔ CŨ TẦM 550 TRIỆU SỐ TỰ ĐỘNG CHO GIA ĐÌNH 4 NGƯỜI Ở HÀ NỘI, ƯU TIÊN XE NHẬT ÍT HỎNG VẶT!!! ' },
  ]);
  assert.equal(groups.get('p1')?.count, 2);
  assert.equal(groups.get('p1')?.isPrimary, true);
  assert.equal(groups.get('p3')?.count, 2);
  assert.equal(groups.get('p3')?.isPrimary, false);
  assert.equal(groups.get('p1')?.groupId, groups.get('p3')?.groupId);
  assert.equal(groups.has('p2'), false);

  const dir = mkdtempSync(join(tmpdir(), 'findlink-dup-xlsx-'));
  try {
    const campaign = withFilterPolicy(literalCampaign({
      campaign_id: 'crawl-11111111-1111-4111-8111-111111111112',
      prompt: 'Tìm người hỏi mua ô tô',
      seed_queries: ['mua ô tô cũ'],
      languages: ['vi'],
    }), 'STANDARD');
    const s1 = makeSnapshot('snap-1', 'root-1', repeated);
    const s2 = makeSnapshot('snap-2', 'root-2', repeated);
    const s3 = makeSnapshot('snap-3', 'root-3', 'Tài chính 600 triệu đang phân vân giữa Toyota Vios cũ và Hyundai Accent lướt cho người mới lái.');
    const mkDecision = (snap: ConversationSnapshot, id: string, why: string) => ({
      ...opportunityEvidenceDecision(campaign, snap, {
        i: 0, topic: 'RELATED', promotion: 'NO', actor: 'CONSUMER', opportunities: ['DIRECT_NEED'],
        usefulness: 'CONCRETE', goal_fit: 'EXACT', hard: 'PASS', time: 'CURRENT',
        ev: [0], why, flags: [],
      }, 'gemini-3.1-flash-lite'),
      id, platform: 'threads' as const, root_post_id: snap.root_post_id, created_at: '2026-12-14T03:03:00.000Z',
    });
    const d1 = mkDecision(s1, 'dec-1', 'Hỏi mua xe');
    const d2 = mkDecision(s2, 'dec-2', 'Hỏi mua xe (đăng chéo nhóm)');
    const d3 = mkDecision(s3, 'dec-3', 'Phân vân Vios và Accent');

    const xlsxPath = join(dir, 'dedup.xlsx');
    await exportOpportunityWorkbook(xlsxPath, {
      campaign, progress: {}, cost: {},
      snapshots: [s1, s2, s3],
      decisions: [d1, d2, d3],
      conversations: [
        { snapshot: s1, decision: d1, stale: false },
        { snapshot: s2, decision: d2, stale: false },
        { snapshot: s3, decision: d3, stale: false },
      ],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(xlsxPath);
    const sheet = wb.getWorksheet('Conversations')!;
    const headers = (sheet.getRow(1).values as unknown[]).slice(1);
    const rootIdx = headers.indexOf('root_post_id') + 1;
    const dupIdIdx = headers.indexOf('duplicate_group_id') + 1;
    const dupCntIdx = headers.indexOf('duplicate_count') + 1;
    assert.ok(dupIdIdx > 30, 'duplicate columns must be appended at the end to preserve legacy indices');
    // Both primary posts (root-1 and root-3) appear BEFORE secondary duplicate copy (root-2).
    const order = [2, 3, 4].map(r => sheet.getRow(r).getCell(rootIdx).value);
    assert.equal(order[2], 'root-2');
    assert.equal(sheet.getRow(4).getCell(dupIdIdx).value, 'DUP-001');
    assert.equal(sheet.getRow(4).getCell(dupCntIdx).value, '2');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
