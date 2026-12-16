export type QueryDistributionMode = 'CORE_SHARED_SHARDED' | 'DUPLICATE_ALL' | 'SHARD_ALL';

export interface QueryDistributionPreferences {
  mode?: QueryDistributionMode;
  facebookCoreSharedCount?: number;
}

export const DEFAULT_FACEBOOK_CORE_SHARED_COUNT = 40;
const VALID_MODES = new Set<QueryDistributionMode>(['CORE_SHARED_SHARDED', 'DUPLICATE_ALL', 'SHARD_ALL']);

export function validateQueryDistributionPreferences(value: unknown): QueryDistributionPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('QUERY_DISTRIBUTION_INVALID');
  const v = value as Record<string, unknown>;
  const allowed = new Set(['mode', 'facebookCoreSharedCount']);
  if (Object.keys(v).some(key => !allowed.has(key))) throw Error('QUERY_DISTRIBUTION_INVALID');
  const out: QueryDistributionPreferences = {};
  if (v.mode !== undefined) {
    if (typeof v.mode !== 'string' || !VALID_MODES.has(v.mode as QueryDistributionMode)) {
      throw Error('QUERY_DISTRIBUTION_INVALID');
    }
    out.mode = v.mode as QueryDistributionMode;
  }
  if (v.facebookCoreSharedCount !== undefined) {
    if (typeof v.facebookCoreSharedCount !== 'number' || !Number.isSafeInteger(v.facebookCoreSharedCount)
      || v.facebookCoreSharedCount < 0 || v.facebookCoreSharedCount > 1000) {
      throw Error('QUERY_DISTRIBUTION_INVALID');
    }
    out.facebookCoreSharedCount = v.facebookCoreSharedCount;
  }
  return out;
}

/**
 * Distributes a prioritized query list across profiles of a single platform.
 * - Single profile: receives 100% of queries in original priority order.
 * - Multiple Facebook profiles (default CORE_SHARED_SHARDED): top core queries run on ALL
 *   Facebook profiles (to cover distinct private groups), while remaining expansion queries
 *   are round-robin sharded so total crawl time does not double.
 * - Multiple Threads profiles (default SHARD_ALL): round-robin sharded with no core duplication
 *   because Threads search is public (no private-group partitioning).
 */
export function distributeProfileQueries(input: {
  platform: 'facebook' | 'threads';
  queries: readonly string[];
  profileIds: readonly string[];
  preferences?: QueryDistributionPreferences | null;
}): Map<string, string[]> {
  const uniqueQueries: string[] = [];
  const seen = new Set<string>();
  for (const query of input.queries) {
    if (typeof query !== 'string') continue;
    const clean = query.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    uniqueQueries.push(clean);
  }
  const uniqueProfiles = [...new Set(input.profileIds.filter(id => typeof id === 'string' && id.trim().length > 0))];
  const result = new Map<string, string[]>();
  if (!uniqueProfiles.length) return result;
  if (uniqueProfiles.length === 1 || !uniqueQueries.length) {
    for (const profileId of uniqueProfiles) result.set(profileId, [...uniqueQueries]);
    return result;
  }

  const mode: QueryDistributionMode = input.preferences?.mode
    ?? (input.platform === 'facebook' ? 'CORE_SHARED_SHARDED' : 'SHARD_ALL');

  if (mode === 'DUPLICATE_ALL') {
    for (const profileId of uniqueProfiles) result.set(profileId, [...uniqueQueries]);
    return result;
  }

  const k = uniqueProfiles.length;
  if (mode === 'SHARD_ALL') {
    if (uniqueQueries.length < k) {
      for (const profileId of uniqueProfiles) result.set(profileId, [...uniqueQueries]);
      return result;
    }
    const buckets: string[][] = Array.from({ length: k }, () => []);
    uniqueQueries.forEach((query, index) => {
      buckets[index % k]!.push(query);
    });
    uniqueProfiles.forEach((profileId, index) => {
      result.set(profileId, buckets[index]!);
    });
    return result;
  }

  // CORE_SHARED_SHARDED
  let coreCount: number;
  if (input.preferences?.facebookCoreSharedCount !== undefined) {
    coreCount = Math.min(uniqueQueries.length, Math.max(0, input.preferences.facebookCoreSharedCount));
  } else if (uniqueQueries.length <= 20) {
    coreCount = uniqueQueries.length;
  } else {
    coreCount = Math.min(
      DEFAULT_FACEBOOK_CORE_SHARED_COUNT,
      Math.max(10, Math.ceil(uniqueQueries.length * 0.25)),
      uniqueQueries.length,
    );
  }

  const core = uniqueQueries.slice(0, coreCount);
  const expansion = uniqueQueries.slice(coreCount);
  const buckets: string[][] = Array.from({ length: k }, () => [...core]);
  expansion.forEach((query, index) => {
    buckets[index % k]!.push(query);
  });
  // Guarantee no profile is left with 0 queries if coreCount === 0 and expansion < k.
  uniqueProfiles.forEach((profileId, index) => {
    result.set(profileId, buckets[index]!.length ? buckets[index]! : [...uniqueQueries]);
  });
  return result;
}
