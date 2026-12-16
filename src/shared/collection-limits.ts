/** Product limits shared by UI/config and bounded collection workers. */
export const MAX_RESULT_TARGET = 100_000;
export const MAX_RAW_POSTS = 1_000_000;
export const MAX_SEARCH_QUERIES = 1000;
export const DEFAULT_RAW_CAP = 500_000;
export const DEFAULT_RUN_BUDGET_USD = 30;
export const DEFAULT_USER_SPEND_LIMITS = { totalUsd: 10_000, dailyUsd: 10_000 } as const;
export const DEFAULT_RUN_MINUTES = 720;
