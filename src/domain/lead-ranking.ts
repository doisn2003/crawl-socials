import type { LeadOpportunityType as OpportunityType, LeadRankingPreferences, LeadTier } from '../shared/lead-ranking.js';

export type { LeadTier, LeadRankingPreferences };

export interface LeadRankResult {
  tier: LeadTier;
  tierOrder: number;
  tierLabel: string;
  score: number;
  topicRelation: string;
  goalFit: string;
  usefulness: string;
  actor: string;
  temporalStatus: string;
  opportunityTypes: OpportunityType[];
}

const VALID_OPPORTUNITIES = new Set<OpportunityType>([
  'DIRECT_NEED', 'LATENT_PROBLEM', 'PERSONAL_DESIRE', 'EXPERIENCE', 'DISCUSSION', 'INTEREST', 'CONTEXT',
]);

const DEFAULT_TIER1: readonly OpportunityType[] = ['DIRECT_NEED'];
const DEFAULT_TIER2: readonly OpportunityType[] = ['DIRECT_NEED', 'DISCUSSION', 'LATENT_PROBLEM', 'PERSONAL_DESIRE'];

export const LEAD_TIER_LABELS: Record<LeadTier, string> = {
  TIER_1_HOT: 'Tầng 1 · Rất sát nhu cầu',
  TIER_2_WARM: 'Tầng 2 · Tiềm năng cao',
  TIER_3_EXPANDED: 'Tầng 3 · Mở rộng / Seeding',
  TIER_4_ADJACENT: 'Tầng 4 · Liên quan lân cận (Adjacent)',
};

const TIER_ORDER: Record<LeadTier, number> = {
  TIER_1_HOT: 1,
  TIER_2_WARM: 2,
  TIER_3_EXPANDED: 3,
  TIER_4_ADJACENT: 4,
};

const BASE_OPPORTUNITY_SCORE: Record<OpportunityType, number> = {
  DIRECT_NEED: 30,
  DISCUSSION: 20,
  LATENT_PROBLEM: 18,
  PERSONAL_DESIRE: 16,
  EXPERIENCE: 12,
  INTEREST: 6,
  CONTEXT: 4,
};

export function validateLeadRankingPreferences(value: unknown): LeadRankingPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('LEAD_RANKING_PREFERENCES_INVALID');
  const v = value as Record<string, unknown>;
  const allowed = new Set([
    'tier1Opportunities', 'tier2Opportunities', 'opportunityBonuses',
    'separateAdjacent', 'preferCurrentTime', 'preferConsumerActor', 'notes',
  ]);
  if (Object.keys(v).some(key => !allowed.has(key))) throw Error('LEAD_RANKING_PREFERENCES_INVALID');
  const result: LeadRankingPreferences = {};
  for (const field of ['tier1Opportunities', 'tier2Opportunities'] as const) {
    if (v[field] !== undefined) {
      if (!Array.isArray(v[field]) || v[field].length > 7
        || v[field].some(item => typeof item !== 'string' || !VALID_OPPORTUNITIES.has(item as OpportunityType))) {
        throw Error('LEAD_RANKING_PREFERENCES_INVALID');
      }
      result[field] = [...new Set(v[field] as OpportunityType[])];
    }
  }
  if (v.opportunityBonuses !== undefined) {
    if (!v.opportunityBonuses || typeof v.opportunityBonuses !== 'object' || Array.isArray(v.opportunityBonuses)) {
      throw Error('LEAD_RANKING_PREFERENCES_INVALID');
    }
    const bonuses: Partial<Record<OpportunityType, number>> = {};
    for (const [k, raw] of Object.entries(v.opportunityBonuses as Record<string, unknown>)) {
      if (!VALID_OPPORTUNITIES.has(k as OpportunityType) || typeof raw !== 'number' || !Number.isFinite(raw) || raw < -30 || raw > 30) {
        throw Error('LEAD_RANKING_PREFERENCES_INVALID');
      }
      bonuses[k as OpportunityType] = Math.round(raw);
    }
    result.opportunityBonuses = bonuses;
  }
  for (const field of ['separateAdjacent', 'preferCurrentTime', 'preferConsumerActor'] as const) {
    if (v[field] !== undefined) {
      if (typeof v[field] !== 'boolean') throw Error('LEAD_RANKING_PREFERENCES_INVALID');
      result[field] = v[field];
    }
  }
  if (v.notes !== undefined) {
    if (typeof v.notes !== 'string' || v.notes.length > 600 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(v.notes)) {
      throw Error('LEAD_RANKING_PREFERENCES_INVALID');
    }
    const clean = v.notes.normalize('NFC').trim();
    if (clean) result.notes = clean;
  }
  return result;
}

function parseOpportunityTypes(raw: unknown): OpportunityType[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is OpportunityType => typeof item === 'string' && VALID_OPPORTUNITIES.has(item as OpportunityType));
  }
  if (typeof raw === 'string') {
    return raw.split(',').map(s => s.trim()).filter((item): item is OpportunityType => VALID_OPPORTUNITIES.has(item as OpportunityType));
  }
  return [];
}

/**
 * Deterministic 4-tier lead ranking from the 8 structured AI evidence axes.
 * Never rejects posts (keeps natural PROVIDER posts and PAST posts for comment seeding);
 * separates ADJACENT into Tier 4 by default and orders rows for sales/seeding workflows.
 */
export function rankDecisionAttributes(
  attributes: Record<string, unknown> | undefined,
  preferences?: LeadRankingPreferences | null,
): LeadRankResult | null {
  if (!attributes) return null;
  const topicRelation = typeof attributes.topic_relation === 'string' ? attributes.topic_relation : '';
  const goalFit = typeof attributes.goal_fit === 'string' ? attributes.goal_fit : '';
  const usefulness = typeof attributes.usefulness === 'string' ? attributes.usefulness : '';
  const actor = typeof attributes.actor === 'string' ? attributes.actor : '';
  const temporalStatus = typeof attributes.temporal_status === 'string' ? attributes.temporal_status : '';
  const opportunityTypes = parseOpportunityTypes(attributes.opportunity_types);

  if (!topicRelation && !goalFit && !usefulness && !opportunityTypes.length) return null;

  const tier1Set = new Set<OpportunityType>(preferences?.tier1Opportunities?.length ? preferences.tier1Opportunities : DEFAULT_TIER1);
  const tier2Set = new Set<OpportunityType>(preferences?.tier2Opportunities?.length ? preferences.tier2Opportunities : DEFAULT_TIER2);
  const separateAdjacent = preferences?.separateAdjacent !== false;
  const preferCurrentTime = preferences?.preferCurrentTime !== false;
  const preferConsumerActor = preferences?.preferConsumerActor !== false;

  const isAdjacent = topicRelation === 'ADJACENT';
  const hasTier1Opp = opportunityTypes.some(t => tier1Set.has(t));
  const hasTier2Opp = opportunityTypes.some(t => tier2Set.has(t));

  let tier: LeadTier;
  if (separateAdjacent && isAdjacent) {
    tier = 'TIER_4_ADJACENT';
  } else if (topicRelation === 'RELATED' && goalFit === 'EXACT' && usefulness === 'CONCRETE' && hasTier1Opp) {
    tier = 'TIER_1_HOT';
  } else if (topicRelation === 'RELATED' && (goalFit === 'EXACT' || usefulness === 'CONCRETE') && (hasTier1Opp || hasTier2Opp)) {
    tier = 'TIER_2_WARM';
  } else if (isAdjacent) {
    tier = 'TIER_4_ADJACENT';
  } else {
    tier = 'TIER_3_EXPANDED';
  }

  let score = tier === 'TIER_1_HOT' ? 80 : tier === 'TIER_2_WARM' ? 60 : tier === 'TIER_3_EXPANDED' ? 40 : 20;
  if (topicRelation === 'RELATED') score += 20;
  else if (topicRelation === 'ADJACENT') score += 5;

  if (goalFit === 'EXACT') score += 25;
  else if (goalFit === 'RELATED') score += 10;

  if (usefulness === 'CONCRETE') score += 20;
  else if (usefulness === 'POSSIBLE') score += 8;

  let bestOppScore = 0;
  for (const opp of opportunityTypes) {
    const bonus = preferences?.opportunityBonuses?.[opp] ?? 0;
    const candidate = (BASE_OPPORTUNITY_SCORE[opp] ?? 0) + bonus;
    if (candidate > bestOppScore) bestOppScore = candidate;
  }
  score += bestOppScore;
  if (opportunityTypes.length > 1) score += Math.min(6, (opportunityTypes.length - 1) * 2);

  if (preferConsumerActor) {
    if (actor === 'CONSUMER') score += 8;
    else if (actor === 'PROXY') score += 6;
    else if (actor === 'PROVIDER') score -= 6;
  }
  if (preferCurrentTime) {
    if (temporalStatus === 'CURRENT') score += 6;
    else if (temporalStatus === 'UNBOUNDED') score += 4;
    else if (temporalStatus === 'PAST') score -= 8;
  }

  return {
    tier,
    tierOrder: TIER_ORDER[tier],
    tierLabel: LEAD_TIER_LABELS[tier],
    score,
    topicRelation: topicRelation || 'UNKNOWN',
    goalFit: goalFit || 'UNKNOWN',
    usefulness: usefulness || 'UNKNOWN',
    actor: actor || 'UNKNOWN',
    temporalStatus: temporalStatus || 'UNKNOWN',
    opportunityTypes,
  };
}

export function compareLeadRanks(
  a: LeadRankResult | null,
  b: LeadRankResult | null,
): number {
  if (a && !b) return -1;
  if (!a && b) return 1;
  if (!a || !b) return 0;
  if (a.tierOrder !== b.tierOrder) return a.tierOrder - b.tierOrder;
  return b.score - a.score;
}

export interface DuplicateGroupInfo {
  groupId: string;
  count: number;
  isPrimary: boolean;
}

const MIN_DUPLICATE_TEXT_LENGTH = 40;

function normalizeForDedup(text: string): string {
  return text
    .normalize('NFC')
    .toLocaleLowerCase('vi')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Identifies cross-group / cross-platform reposts sharing identical normalized text (>= 40 chars).
 * Never deletes rows (different groups still hold distinct comment threads for seeding); tags
 * duplicates with a deterministic group ID & count and marks the first (highest-ranked) occurrence as primary.
 */
export function computeDuplicateGroups(
  items: readonly { id: string; text: string }[],
): Map<string, DuplicateGroupInfo> {
  const buckets = new Map<string, string[]>();
  for (const item of items) {
    const norm = normalizeForDedup(item.text || '');
    if (norm.length < MIN_DUPLICATE_TEXT_LENGTH) continue;
    const key = `${norm.slice(0, 160)}|${Math.round(norm.length / 20)}`;
    const list = buckets.get(key) ?? [];
    list.push(item.id);
    buckets.set(key, list);
  }
  const result = new Map<string, DuplicateGroupInfo>();
  let groupSeq = 0;
  for (const ids of buckets.values()) {
    if (ids.length < 2) continue;
    const groupId = `DUP-${String(++groupSeq).padStart(3, '0')}`;
    ids.forEach((id, index) => {
      result.set(id, { groupId, count: ids.length, isPrimary: index === 0 });
    });
  }
  return result;
}
