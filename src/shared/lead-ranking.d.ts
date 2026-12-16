export type LeadOpportunityType =
  | 'DIRECT_NEED'
  | 'LATENT_PROBLEM'
  | 'PERSONAL_DESIRE'
  | 'EXPERIENCE'
  | 'DISCUSSION'
  | 'INTEREST'
  | 'CONTEXT';

export type LeadTier = 'TIER_1_HOT' | 'TIER_2_WARM' | 'TIER_3_EXPANDED' | 'TIER_4_ADJACENT';

export interface LeadRankingPreferences {
  /** Opportunity types elevated into Tier 1 when combined with RELATED + EXACT + CONCRETE. Defaults to ['DIRECT_NEED']. */
  tier1Opportunities?: LeadOpportunityType[];
  /** Opportunity types eligible for Tier 2. Defaults to ['DIRECT_NEED', 'DISCUSSION', 'LATENT_PROBLEM', 'PERSONAL_DESIRE']. */
  tier2Opportunities?: LeadOpportunityType[];
  /** Extra score bonus for specific opportunity types (range -30..30). */
  opportunityBonuses?: Partial<Record<LeadOpportunityType, number>>;
  /** Keep ADJACENT posts separated in Tier 4 (default true). */
  separateAdjacent?: boolean;
  /** Prefer CURRENT/UNBOUNDED over PAST in score ordering without rejecting PAST (default true). */
  preferCurrentTime?: boolean;
  /** Prefer CONSUMER/PROXY over PROVIDER in score ordering without rejecting natural PROVIDER posts (default true). */
  preferConsumerActor?: boolean;
  /** Short Vietnamese rationale from the Desktop AI explaining the ranking strategy. */
  notes?: string;
}
