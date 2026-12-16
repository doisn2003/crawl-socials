import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCafeLocalPrefilterConfig,
  CAFE_EXPANSION_GUIDANCE,
  CAFE_PLANNER_GUIDANCE,
  rankCafeDiscoveryQueries,
  scoreCafeDiscoveryQuery,
} from '../src/domain/cafe-domain-profile.js';
import { createLocalPrefilter } from '../src/domain/local-prefilter.js';
import { discoveryPortfolioBudget, discoveryWaves } from '../src/domain/discovery-contract.js';
import { DISCOVERY_WIRE_EVIDENCE } from '../src/application/semantic-campaign.js';
import { COVERAGE_WAVE_SYSTEM, coverageWaveSchema } from '../src/application/coverage-portfolio.js';
import { validateModelRequest } from '../src/backend/ai-contract.js';
import { EXPERIMENT_SCHEMA as discoverySchema, EXPERIMENT_SYSTEM as discoverySystem } from '../src/domain/opportunity-keywords.mjs';

test('cafe query ranking prioritizes direct cafe requests and use-cases ahead of generic single-word anchors', () => {
  const ranked = rankCafeDiscoveryQueries([
    { text: 'cafe', family_id: 'TOPIC' },
    { text: 'cà phê', family_id: 'TOPIC' },
    { text: 'tìm quán cafe học bài yên tĩnh', family_id: 'PROVIDER_SEARCH' },
    { text: 'gợi ý quán cf chạy deadline', family_id: 'RECOMMENDATION' },
    { text: 'review quán cafe view đẹp', family_id: 'REVIEW' },
    { text: 'đi cf cuối tuần', family_id: 'COLLOQUIAL_REQUEST' },
  ]);

  assert.equal(ranked[0]!.text, 'tìm quán cafe học bài yên tĩnh');
  assert.equal(ranked[1]!.text, 'gợi ý quán cf chạy deadline');
  assert.ok(ranked[0]!.priority >= 95);
  assert.ok(ranked[2]!.text === 'review quán cafe view đẹp');
  assert.ok(ranked.at(-1)!.priority < 45);
  assert.ok(scoreCafeDiscoveryQuery({ text: 'xin địa chỉ quán cafe mở khuya', familyId: 'RECOMMENDATION' }) >
    scoreCafeDiscoveryQuery({ text: 'cà phê', familyId: 'TOPIC' }));
});

test('discoveryPortfolioBudget and discoveryWaves build large cafe-ranked initial wave', () => {
  const small = discoveryPortfolioBudget(500);
  assert.ok(small.minimum_useful_queries >= 96);
  assert.ok(small.preferred_queries >= 150);

  const large = discoveryPortfolioBudget(1000);
  assert.ok(large.minimum_useful_queries >= 120);
  assert.ok(large.preferred_queries >= 200);

  const waves = discoveryWaves([
    { text: 'cafe', family_id: 'TOPIC', facet_ids: ['f1'], origin: 'MODEL', rationale: 'broad' },
    { text: 'tìm quán cafe học bài', family_id: 'PROVIDER_SEARCH', facet_ids: ['f1'], origin: 'MODEL', rationale: 'direct' },
  ]);
  assert.equal(waves[0]!.text, 'tìm quán cafe học bài');
  assert.equal(waves[0]!.wave, 0);
});

test('cafe default zero-cost local prefilter blocks agricultural/B2B/real-estate noise while keeping cafe seekers and ads/seeding', () => {
  const cfg = buildCafeLocalPrefilterConfig('Tìm khách muốn đi quán cafe học bài, hẹn hò', 'Tiny Cafe', 'CONSISTENT');
  assert.ok(cfg);
  const prefilter = createLocalPrefilter(cfg);
  assert.equal(prefilter.active, true);

  // Off-industry noise MUST be dropped at $0
  assert.equal(prefilter.evaluate('threads', 'Cập nhật giá cà phê hôm nay Đắk Lắk tăng mạnh trên sàn London').keep, false);
  assert.equal(prefilter.evaluate('facebook', 'Cần sang nhượng quán cafe mặt tiền quận 1 giá rẻ').keep, false);
  assert.equal(prefilter.evaluate('facebook', 'Quán mình cần tuyển barista và tuyển thu ngân ca tối').keep, false);
  assert.equal(prefilter.evaluate('facebook', 'Thanh lý máy pha cà phê 2 group mới 95%').keep, false);
  assert.equal(prefilter.evaluate('facebook', 'Bán nhà mặt tiền sổ hồng riêng hẻm ô tô gần quán cafe').keep, false);

  // Genuine cafe seekers & Threads youth slang MUST be kept
  assert.equal(prefilter.evaluate('threads', 'Mọi người gợi ý quán cf nào yên tĩnh chạy deadline ở Hà Nội với').keep, true);
  assert.equal(prefilter.evaluate('facebook', 'Cuối tuần muốn đi cafe chill hẹn hò, có quán nào decor xinh không ạ?').keep, true);
  // Exempt safety valve protects a real cafe seeker even if post mentions an excluded phrase
  assert.equal(prefilter.evaluate('threads', 'Đi cf với bạn gần chỗ bán nhà mặt tiền mà quán đó ngon lắm, gợi ý quán khác với').keep, true);
  // Cafe ads & seeding MUST NOT be blocked by local prefilter (Consistent mode keeps ads/seeding)
  assert.equal(prefilter.evaluate('facebook', 'Tiny Cafe ưu đãi 20% trà trái cây và cà phê muối cho các bạn chạy deadline tuần này!').keep, true);

  // OFF mode disables prefilter
  assert.equal(buildCafeLocalPrefilterConfig('Tìm quán cafe', '', 'OFF'), null);

  // User explicitly searching for barista hiring auto-exempts that term
  const hiringCfg = buildCafeLocalPrefilterConfig('Tìm bài tuyển barista ở Hà Nội', '', 'STANDARD');
  const hiringFilter = createLocalPrefilter(hiringCfg);
  assert.equal(hiringFilter.evaluate('facebook', 'Quán cần tuyển barista ca sáng tại Hà Nội').keep, true);
});

test('cafe guidance stays synchronized with backend AI contract validation', () => {
  assert.ok(DISCOVERY_WIRE_EVIDENCE.includes(CAFE_PLANNER_GUIDANCE));
  assert.ok(COVERAGE_WAVE_SYSTEM.includes(CAFE_EXPANSION_GUIDANCE));

  const plannerReq = validateModelRequest({
    purpose: 'campaign-planner-v3.0.0-opportunity-coverage',
    system: discoverySystem + DISCOVERY_WIRE_EVIDENCE,
    schema: { ...discoverySchema, properties: { ...discoverySchema.properties, intent_revision: { type: 'integer', enum: [1] } } },
    input: {
      PROMPT: 'Tìm khách đi cafe học bài',
      revision: 1,
    },
    max_output_tokens: 16_000,
  }, 'PLAN');
  assert.equal(plannerReq.purpose, 'campaign-planner-v3.0.0-opportunity-coverage');

  const slots = ['q01', 'q02', 'q03'];
  const expansionReq = validateModelRequest({
    purpose: 'coverage-query-expansion-v4',
    system: COVERAGE_WAVE_SYSTEM,
    schema: coverageWaveSchema(slots),
    input: {
      slot_registry: slots.map(slot_id => ({ slot_id, bucket_id: 'DIRECT_NEED', bucket_slot: 'q1' })),
    },
    max_output_tokens: 12_000,
  }, 'COLLECT_AI');
  assert.equal(expansionReq.purpose, 'coverage-query-expansion-v4');
});
