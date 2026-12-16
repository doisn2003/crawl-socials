export type LocalPrefilterPlatform = 'facebook' | 'threads';

export interface LocalPrefilterConfig {
  /** Phrases that unambiguously indicate off-topic noise (e.g., real estate "hẻm ô tô", "sổ hồng riêng"). */
  excludeTerms?: string[];
  /** Optional global anchor terms: if non-empty, post must contain at least one. */
  requireAnyTerms?: string[];
  /** Optional per-platform anchor terms (e.g., require car anchors on Threads where fuzzy search is noisy). */
  requireAnyTermsByPlatform?: Partial<Record<LocalPrefilterPlatform, string[]>>;
  /** Safety valve: posts matching any exempt term are NEVER dropped by excludeTerms or requireAnyTerms. */
  exemptIfContains?: string[];
}

export type LocalPrefilterVerdict =
  | { keep: true }
  | { keep: false; reason: 'EXCLUDE_TERM' | 'MISSING_REQUIRED_TERM'; matchedTerm?: string };

export interface LocalPrefilterStats {
  droppedTotal: number;
  droppedByPlatform: Record<LocalPrefilterPlatform, number>;
  byReason: Record<string, number>;
}

const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;

function normalizeText(value: string): string {
  return value.normalize('NFC').toLocaleLowerCase('vi').replace(/\s+/gu, ' ').trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function compileMatcher(term: string): RegExp {
  const clean = normalizeText(term);
  // Require Unicode letter/number boundary around the term so short tokens like "xe" or "đất"
  // do not match substrings inside unrelated words ("xem", "đặt").
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(clean)}(?![\\p{L}\\p{N}])`, 'u');
}

function validateTermList(raw: unknown, maxItems: number): string[] {
  if (!Array.isArray(raw) || raw.length > maxItems) throw Error('LOCAL_PREFILTER_INVALID');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.length > 120 || CONTROL_CHARS.test(item)) {
      throw Error('LOCAL_PREFILTER_INVALID');
    }
    const clean = normalizeText(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function validateLocalPrefilterConfig(value: unknown): LocalPrefilterConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('LOCAL_PREFILTER_INVALID');
  const v = value as Record<string, unknown>;
  const allowed = new Set(['excludeTerms', 'requireAnyTerms', 'requireAnyTermsByPlatform', 'exemptIfContains']);
  if (Object.keys(v).some(key => !allowed.has(key))) throw Error('LOCAL_PREFILTER_INVALID');

  const out: LocalPrefilterConfig = {};
  if (v.excludeTerms !== undefined) out.excludeTerms = validateTermList(v.excludeTerms, 100);
  if (v.requireAnyTerms !== undefined) out.requireAnyTerms = validateTermList(v.requireAnyTerms, 100);
  if (v.exemptIfContains !== undefined) out.exemptIfContains = validateTermList(v.exemptIfContains, 50);
  if (v.requireAnyTermsByPlatform !== undefined) {
    if (!v.requireAnyTermsByPlatform || typeof v.requireAnyTermsByPlatform !== 'object' || Array.isArray(v.requireAnyTermsByPlatform)) {
      throw Error('LOCAL_PREFILTER_INVALID');
    }
    const map = v.requireAnyTermsByPlatform as Record<string, unknown>;
    if (Object.keys(map).some(k => k !== 'facebook' && k !== 'threads')) throw Error('LOCAL_PREFILTER_INVALID');
    const byPlatform: Partial<Record<LocalPrefilterPlatform, string[]>> = {};
    if (map.facebook !== undefined) byPlatform.facebook = validateTermList(map.facebook, 100);
    if (map.threads !== undefined) byPlatform.threads = validateTermList(map.threads, 100);
    out.requireAnyTermsByPlatform = byPlatform;
  }
  return out;
}

/**
 * Deterministic, zero-cost local pre-filter executed BEFORE rawCap counting and Gemini AI queueing.
 * Never calls external models or networks.
 */
export function createLocalPrefilter(config: LocalPrefilterConfig | null | undefined) {
  const valid = config ? validateLocalPrefilterConfig(config) : null;
  const excludeRules = (valid?.excludeTerms ?? []).map(term => ({ term, re: compileMatcher(term) }));
  const exemptRules = (valid?.exemptIfContains ?? []).map(term => ({ term, re: compileMatcher(term) }));
  const globalRequire = (valid?.requireAnyTerms ?? []).map(term => ({ term, re: compileMatcher(term) }));
  const byPlatformRequire: Record<LocalPrefilterPlatform, { term: string; re: RegExp }[]> = {
    facebook: (valid?.requireAnyTermsByPlatform?.facebook ?? []).map(term => ({ term, re: compileMatcher(term) })),
    threads: (valid?.requireAnyTermsByPlatform?.threads ?? []).map(term => ({ term, re: compileMatcher(term) })),
  };

  const active = excludeRules.length > 0 || globalRequire.length > 0
    || byPlatformRequire.facebook.length > 0 || byPlatformRequire.threads.length > 0;

  return {
    active,
    evaluate(platform: LocalPrefilterPlatform, text: string): LocalPrefilterVerdict {
      if (!active) return { keep: true };
      const normalized = normalizeText(typeof text === 'string' ? text : '');
      if (!normalized) return { keep: true };

      if (exemptRules.some(rule => rule.re.test(normalized))) {
        return { keep: true };
      }
      for (const rule of excludeRules) {
        if (rule.re.test(normalized)) {
          return { keep: false, reason: 'EXCLUDE_TERM', matchedTerm: rule.term };
        }
      }
      const required = byPlatformRequire[platform].length > 0 ? byPlatformRequire[platform] : globalRequire;
      if (required.length > 0 && !required.some(rule => rule.re.test(normalized))) {
        return { keep: false, reason: 'MISSING_REQUIRED_TERM' };
      }
      return { keep: true };
    },
  };
}

export function emptyLocalPrefilterStats(): LocalPrefilterStats {
  return {
    droppedTotal: 0,
    droppedByPlatform: { facebook: 0, threads: 0 },
    byReason: {},
  };
}
