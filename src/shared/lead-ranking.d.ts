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
  tier1Opportunities?: LeadOpportunityType[];
  tier2Opportunities?: LeadOpportunityType[];
  opportunityBonuses?: Partial<Record<LeadOpportunityType, number>>;
  separateAdjacent?: boolean;
  preferCurrentTime?: boolean;
  preferConsumerActor?: boolean;
  notes?: string;
}
