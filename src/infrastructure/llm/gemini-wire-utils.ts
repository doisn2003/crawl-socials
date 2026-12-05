import { createHash } from 'node:crypto';
import type { ModelPrice, ModelUsage } from '../../application/ports/model-gateway.js';

export const GEMINI_25_FLASH_LITE_PRICE: ModelPrice = Object.freeze({
  input_per_million: 0.10, output_per_million: 0.40, cached_input_per_million: 0.01,
  observed_at: '2026-11-03', source: 'https://aistudio.google.com/docs/pricing#gemini-2.5-flash-lite',
});

export const GEMINI_FLASH_LITE_PRICE: ModelPrice = Object.freeze({
  input_per_million: 0.25, output_per_million: 1.50, cached_input_per_million: 0.025,
  observed_at: '2026-10-30', source: 'https://ai.google.dev/gemini-api/docs/pricing',
});

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  return '{' + Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => JSON.stringify(k) + ':' + stableJson(v)).join(',') + '}';
}

export const modelHash = (value: unknown): string => createHash('sha256').update(stableJson(value)).digest('hex');

/** Gemini's constrained decoder rejects some otherwise valid schemas with many bounded arrays.
 * Keep type/enum/required structure in the wire schema; application validators enforce size limits. */
export function geminiWireSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(geminiWireSchema);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !['minItems', 'maxItems', 'additionalProperties'].includes(key))
    .map(([key, child]) => [key, key === 'properties' && child && typeof child === 'object' && !Array.isArray(child)
      ? Object.fromEntries(Object.entries(child).map(([property, definition]) => [property, geminiWireSchema(definition)]))
      : geminiWireSchema(child)]));
}

export function parseGeminiUsage(value: unknown): ModelUsage | null {
  if (!value || typeof value !== 'object') return null;
  const u = value as Record<string, unknown>;
  const input = u.promptTokenCount, cached = u.cachedContentTokenCount ?? 0;
  const generated = u.candidatesTokenCount ?? 0, thinking = u.thoughtsTokenCount ?? 0;
  if (![input, cached, generated, thinking].every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)) return null;
  const inputNumber = input as number, thinkingNumber = thinking as number;
  const total = typeof u.totalTokenCount === 'number' && Number.isFinite(u.totalTokenCount) ? u.totalTokenCount : inputNumber;
  return { input_tokens: inputNumber, cached_input_tokens: Math.min(inputNumber, cached as number),
    output_tokens: Math.max((generated as number) + thinkingNumber, total - inputNumber), thinking_tokens: thinkingNumber };
}

export function pricedUsage(usage: ModelUsage, price: ModelPrice): number {
  return ((usage.input_tokens - usage.cached_input_tokens) * price.input_per_million
    + usage.cached_input_tokens * price.cached_input_per_million + usage.output_tokens * price.output_per_million) / 1_000_000;
}
