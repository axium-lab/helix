/**
 * Token accounting for the Messages API — the vocabulary, and nothing else.
 *
 * **Public API**, like the OpenAI and Gemini mappers: a proxy forwarding the
 * provider's bytes verbatim holds the usage object but no `DecodedRequest`, so it
 * cannot reach this through `decodeResponse`.
 *
 * The asymmetry that matters here is not a renaming but a **definition**: on this
 * wire `input_tokens` counts only the tokens *after the last cache breakpoint*.
 * The documented total is
 *
 *     input_tokens + cache_creation_input_tokens + cache_read_input_tokens
 *
 * whereas OpenAI's `prompt_tokens` and Gemini's `promptTokenCount` already
 * include their cached tokens. So the IR's `input_tokens` is that sum, which is
 * what makes `input_tokens + output_tokens === total_tokens` hold here as it does
 * on the other two, and `cached_tokens` reports the cache reads as a slice of it.
 * The 5-minute / 1-hour creation breakdown stays in `metadata.raw`.
 *
 * One function covers both the `usage` of a complete `Message` and the one on a
 * streamed `message_delta`: the same fields, nullable on the delta.
 */

import type { HelixUsage } from '../../core/index.js';
import { num, record } from './shared.js';

export function decodeMessagesUsage(raw: unknown): HelixUsage | undefined {
  const u = record(raw);
  if (!u) return undefined;

  const uncached = num(u.input_tokens);
  const cacheCreation = num(u.cache_creation_input_tokens);
  const cacheRead = num(u.cache_read_input_tokens);
  const input = uncached + cacheCreation + cacheRead;
  const output = num(u.output_tokens);

  const out: HelixUsage = {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
  };

  if (typeof u.cache_read_input_tokens === 'number') {
    out.input_tokens_details = { cached_tokens: u.cache_read_input_tokens };
  }
  const thinking = record(u.output_tokens_details)?.thinking_tokens;
  if (typeof thinking === 'number') {
    out.output_tokens_details = { reasoning_tokens: thinking };
  }

  return out;
}

/**
 * IR → wire. The inverse is lossy by construction: the IR has one cached count,
 * so cache *creation* folds back into `input_tokens`.
 */
export function encodeMessagesUsage(usage: HelixUsage): Record<string, unknown> {
  const cached = usage.input_tokens_details?.cached_tokens ?? 0;
  const out: Record<string, unknown> = {
    input_tokens: Math.max(0, usage.input_tokens - cached),
    output_tokens: usage.output_tokens,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
  };
  if (usage.output_tokens_details?.reasoning_tokens !== undefined) {
    out.output_tokens_details = {
      thinking_tokens: usage.output_tokens_details.reasoning_tokens,
    };
  }
  return out;
}
