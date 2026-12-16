import type { LocalPrefilterConfig } from './local-prefilter.js';

/**
 * Domain specialization for the Vietnamese coffee-shop / cafe edition (Tiny Cafe).
 * Keeps user evidence strictly grounded while equipping the built-in AI planner
 * to generate a broad, high-intent Vietnamese cafe keyword portfolio without an
 * external Desktop AI / MCP helper.
 */
export const CAFE_PLANNER_GUIDANCE = `
Vietnamese coffee-shop (quán cà phê / cafe lifestyle) retrieval guidance:
- Produce a rich initial portfolio (aim for 60-96 distinct grounded Vietnamese queries whenever the topic supports it; do not stop at 15-25 phrases) ordered from highest customer intent first to broader discovery last.
- Cover natural Vietnamese cafe-goer phrasing across Facebook groups and Threads:
  1) Direct cafe recommendations & location requests ("tìm quán cafe", "gợi ý quán cf", "xin địa chỉ quán cà phê", "quán cafe nào ngon", "recommend quán cafe", "quán ruột").
  2) Core visit purposes: study / work / deadline ("cafe học bài", "quán cf chạy deadline", "cafe làm việc yên tĩnh", "quán có ổ điện wifi mạnh", "ngồi lâu không đuổi"), chill / date / hangout ("cafe chill", "cafe hẹn hò", "quán cf tâm sự", "cafe tụ tập bạn bè"), aesthetic / photo ("cafe view đẹp", "quán cf sống ảo", "cafe decor xinh", "quán núp hẻm", "hidden gem"), late-night / solo ("cafe mở khuya", "cafe 24h", "cafe đọc sách", "đi cf một mình").
  3) Drinks & experience ("cà phê muối", "bạc xỉu", "cold brew", "matcha latte", "trà trái cây", "đồ uống ngon", "bánh ngon").
  4) Reviews, comparisons & pain points ("review quán cafe", "quán cafe ồn quá", "đông hết chỗ", "đổi quán mới").
  5) Natural Vietnamese youth slang used heavily on Threads ("đi cf", "kiếm quán cf", "chạy dl", "cày deadline", "trốn nắng", "chữa lành", "quán xinh").
- Only generate queries grounded in the user's requested branches/facets (never invent unrelated cities/districts not mentioned or implied).
- Avoid off-industry agricultural/B2B noise phrases (raw coffee bean commodity prices, shop transfer/sang nhượng quán, barista recruitment, commercial espresso machine sales, real estate listings).`;

export const CAFE_EXPANSION_GUIDANCE = `
Vietnamese coffee-shop (quán cà phê) expansion guidance:
- Fill EVERY requested slot with fresh, distinct Vietnamese cafe-goer searches that real customers write on Threads and Facebook groups (abbreviations like "cf", "dl", colloquial hangouts, study/WFH/chill/date/aesthetic/drink-specific wording, reviews, dissatisfaction with noisy/crowded cafes).
- Put high-intent recommendation/search queries first and never pad with off-industry B2B/agricultural/real-estate terms (giá cà phê nông sản, sang nhượng quán, tuyển pha chế/barista, thanh lý máy pha, bán nhà/sổ hồng).`;

const FAMILY_BASE_SCORE: Record<string, number> = {
  PROVIDER_SEARCH: 95,
  RECOMMENDATION: 94,
  DIRECT_NEED: 94,
  SOLUTION: 88,
  PROXY: 87,
  PRICE: 86,
  REQUEST: 88,
  REVIEW: 84,
  COMPARISON: 82,
  DEBATE: 80,
  DISSATISFACTION: 79,
  PROBLEM: 78,
  FAILED_ATTEMPT: 77,
  OBJECTION: 76,
  DECISION: 78,
  COLLOQUIAL_REQUEST: 76,
  OCCASION: 74,
  CONVENIENCE: 74,
  ASPIRATION: 72,
  LIFESTYLE: 72,
  RETURN_SWITCH: 72,
  USE_CASE: 70,
  POSITIVE_EXPERIENCE: 66,
  FEELING: 65,
  EXPERIENCE: 65,
  BEGINNER: 64,
  CAUSE: 63,
  DIY: 60,
  TOPIC_SYNONYMS: 60,
  ABBREVIATIONS: 60,
  TOPIC: 56,
  COMMUNITY: 56,
  LATENT_CONTEXT: 54,
  DISCUSSION: 56,
  BROAD: 52,
};

const DIRECT_INTENT_RE = /(?:tìm\s+quán|kiếm\s+quán|gợi\s+ý|xin\s+(?:địa\s+chỉ|list|gợi\s+ý|review)|quán\s+(?:cafe|cà\s+phê|cf)\s+nào|chỗ\s+nào|ở\s+đâu|recommend|review\s+quán|quán\s+ruột)/iu;
const CAFE_USE_CASE_RE = /(?:học\s+bài|chạy\s+(?:deadline|dl)|cày\s+(?:deadline|dl)|làm\s+việc|yên\s+tĩnh|ổ\s+điện|wifi|view\s+đẹp|sống\s+ảo|chụp\s+(?:ảnh|hình)|hẹn\s+hò|tâm\s+sự|chill|đọc\s+sách|mở\s+khuya|24h|núp\s+hẻm|hidden\s+gem|cà\s+phê\s+muối|bạc\s+xỉu|cold\s+brew|matcha|trà\s+trái\s+cây|decor\s+xinh)/iu;
const GENERIC_SINGLE_CAFE_RE = /^(?:cafe|cà\s+phê|cf|quán|nước|trà)$/iu;

function normalizeVi(value: string): string {
  return value.normalize('NFC').toLocaleLowerCase('vi').replace(/\s+/gu, ' ').trim();
}

/**
 * Deterministic Round-1 query priority scorer (10..100) tailored for cafe discovery.
 * Ensures high-intent cafe recommendation / use-case queries always run first and
 * claim the Top-40 Facebook Core-Shared slots before generic single-word anchors.
 */
export function scoreCafeDiscoveryQuery(input: {
  text: string;
  familyId?: string | undefined;
  family?: string | undefined;
  bucketId?: string | undefined;
}): number {
  const clean = normalizeVi(input.text ?? '');
  if (!clean) return 10;

  let score: number = (input.familyId ? FAMILY_BASE_SCORE[input.familyId] : undefined)
    ?? (input.bucketId ? FAMILY_BASE_SCORE[input.bucketId] : undefined)
    ?? (input.family ? FAMILY_BASE_SCORE[input.family] : undefined)
    ?? 60;

  if (DIRECT_INTENT_RE.test(clean)) score += 6;
  if (CAFE_USE_CASE_RE.test(clean)) score += 4;
  if (GENERIC_SINGLE_CAFE_RE.test(clean)) score -= 18;

  return Math.max(10, Math.min(100, Math.round(score)));
}

/**
 * Deterministically ranks a list of discovery queries from highest cafe intent to lowest,
 * preserving relative input order on ties.
 */
export function rankCafeDiscoveryQueries<T extends { text: string; family_id?: string | undefined; family?: string | undefined; bucket_id?: string | undefined }>(
  queries: readonly T[],
): Array<T & { priority: number }> {
  return queries
    .map((item, index) => ({
      item,
      index,
      priority: scoreCafeDiscoveryQuery({
        text: item.text,
        familyId: item.family_id,
        family: item.family,
        bucketId: item.bucket_id,
      }),
    }))
    .sort((a, b) => b.priority - a.priority || a.index - b.index)
    .map(({ item, priority }) => ({ ...item, priority }));
}

/**
 * Zero-cost local pre-filter defaults for the Vietnamese cafe industry.
 * Strictly blocks unambiguous off-industry noise (commodity coffee bean prices,
 * shop transfers, barista hiring, commercial espresso machine B2B, real estate)
 * BEFORE rawCap & Gemini AI — while NEVER blocking cafe reviews, cafe ads, or seeding
 * (preserving Phase 1's Consistent mode guarantee).
 */
export const CAFE_DEFAULT_EXCLUDE_TERMS: readonly string[] = [
  // Agricultural / commodity coffee prices
  'giá cà phê hôm nay',
  'cà phê nhân xô',
  'giá tiêu hôm nay',
  'sàn london',
  'sàn new york',
  'giá cà phê tây nguyên',
  'giá cà phê đắk lắk',
  'giá cà phê lâm đồng',
  'thu hoạch cà phê',
  'mùa hái cà phê',
  'xuất khẩu cà phê',
  // Shop transfers, B2B equipment & staffing
  'sang nhượng quán',
  'sang quán cafe',
  'sang quán cà phê',
  'sang gấp quán',
  'tuyển nhân viên pha chế',
  'tuyển barista',
  'tuyển phục vụ quán',
  'tuyển thu ngân',
  'tuyển tạp vụ',
  'thanh lý máy pha cà phê',
  'bán máy pha cà phê',
  'thi công quán cafe',
  'setup quán cafe',
  'nhượng quyền cà phê',
  'nhượng quyền cafe',
  'cung cấp cà phê hạt sỉ',
  'rang xay gia công',
  // Real estate listings piggybacking on "cafe"
  'sổ hồng riêng',
  'sổ đỏ chính chủ',
  'bán nhà mặt tiền',
  'cho thuê nhà nguyên căn',
  'hẻm xe hơi',
  'hẻm ô tô',
  'ngõ ô tô',
];

export const CAFE_DEFAULT_EXEMPT_TERMS: readonly string[] = [
  'tìm quán',
  'kiếm quán',
  'gợi ý quán',
  'quán cafe nào',
  'quán cà phê nào',
  'quán cf nào',
  'xin địa chỉ quán',
  'review quán',
  'đi cafe',
  'đi cà phê',
  'đi cf',
  'ngồi làm việc',
  'chạy deadline',
  'chạy dl',
  'cafe học bài',
  'cafe chill',
  'cafe hẹn hò',
];

/**
 * Builds the default cafe-domain zero-cost local pre-filter for AI filter modes.
 * - Returns null in OFF mode (manual keyword collection stays untouched).
 * - Automatically exempts any exclude term that appears in the user's own prompt/context
 *   so an explicit user search is never blocked by defaults.
 */
export function buildCafeLocalPrefilterConfig(
  prompt?: string | null,
  brandContext?: string | null,
  filterMode?: string | null,
): LocalPrefilterConfig | null {
  if (filterMode === 'OFF') return null;
  const userText = normalizeVi(`${prompt ?? ''} ${brandContext ?? ''}`);
  const excludeTerms = CAFE_DEFAULT_EXCLUDE_TERMS.filter(term => !userText.includes(normalizeVi(term)));
  return {
    excludeTerms,
    exemptIfContains: [...CAFE_DEFAULT_EXEMPT_TERMS],
  };
}
