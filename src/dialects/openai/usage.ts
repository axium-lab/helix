/**
 * Token accounting for both OpenAI surfaces — the vocabulary, and nothing else.
 *
 * **Public API**, for the same reason as the Gemini pair: a proxy that forwards
 * the provider's bytes verbatim has the usage object in hand but not a
 * `DecodedRequest`, so it cannot reach this translation through `decodeResponse`.
 * See `../gemini/usage.ts` for the full argument, including why this is two
 * functions and not a method on `Dialect`.
 *
 * A sibling of the Gemini file rather than something shared with it: dialects
 * must not learn about each other, and what is common here is the assembly of
 * three counters, small enough that duplicating it costs less than the coupling
 * would.
 *
 * The shape difference from Gemini is that OpenAI nests its breakdowns — the
 * cached and reasoning counts live one level down, under
 * `prompt_tokens_details` / `completion_tokens_details` on chat and
 * `input_tokens_details` / `output_tokens_details` on responses.
 */

import type { HelixUsage } from '../../core/index.js';

/** `usage` from `POST /v1/chat/completions`, streaming or not. */
export function decodeChatUsage(raw: unknown): HelixUsage | undefined {
  const u = record(raw);
  if (!u) return undefined;

  return assemble({
    input: u.prompt_tokens,
    output: u.completion_tokens,
    total: u.total_tokens,
    cached: record(u.prompt_tokens_details)?.cached_tokens,
    reasoning: record(u.completion_tokens_details)?.reasoning_tokens,
  });
}

/**
 * `usage` from `POST /v1/responses`.
 *
 * The field names already match the IR here — asymmetry 8 does not apply — but
 * the object is still rebuilt field by field rather than passed through, so an
 * unknown key never rides into the IR unvalidated.
 */
export function decodeResponsesUsage(raw: unknown): HelixUsage | undefined {
  const u = record(raw);
  if (!u) return undefined;

  return assemble({
    input: u.input_tokens,
    output: u.output_tokens,
    total: u.total_tokens,
    cached: record(u.input_tokens_details)?.cached_tokens,
    reasoning: record(u.output_tokens_details)?.reasoning_tokens,
  });
}

interface Counts {
  input: unknown;
  output: unknown;
  total: unknown;
  cached: unknown;
  reasoning: unknown;
}

/**
 * The three totals coerce to `0` because a provider omits a counter rather than
 * sending a zero. The detail buckets are attached only when the provider reported
 * one, so a plain response still decodes to a bare three-field object.
 *
 * There is no `tool_use_tokens` arm: OpenAI reports no equivalent on either
 * surface, which is also why a Gemini response translated to an OpenAI shape
 * loses that count.
 */
function assemble(counts: Counts): HelixUsage {
  const out: HelixUsage = {
    input_tokens: num(counts.input),
    output_tokens: num(counts.output),
    total_tokens: num(counts.total),
  };

  if (typeof counts.cached === 'number') {
    out.input_tokens_details = { cached_tokens: counts.cached };
  }
  if (typeof counts.reasoning === 'number') {
    out.output_tokens_details = { reasoning_tokens: counts.reasoning };
  }

  return out;
}

/**
 * `undefined` if and only if there was no object to read — an empty object still
 * decodes to `{0,0,0}`, but a missing one stays missing, so a caller can tell "no
 * usage was reported" from "nothing was spent".
 *
 * Doubles as the guard for the nested detail objects, which the previous
 * hand-written decoders reached through an unchecked cast.
 */
function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}
