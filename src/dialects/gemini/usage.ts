/**
 * Token accounting for both Gemini surfaces — the vocabulary, and nothing else.
 *
 * **Public API.** A proxy that streams the provider's bytes through verbatim
 * never builds a `DecodedRequest`, so it cannot reach this translation through
 * `decodeResponse`, and going through `decodeRequest` to get one is worse than
 * useless: it throws on input the proxy is happily forwarding — an interaction
 * launched with `agent` instead of `model` — and a `catch` around the accounting
 * then loses the whole request's spend. What such a caller needs is only the
 * field names. It already knows *where* the object is, because it walked the
 * protocol: the last SSE frame carrying `usageMetadata`, the
 * `interaction.completed` event, or `body.usageMetadata` / `body.usage` at the
 * root of a non-streaming response.
 *
 * Lives in the dialect rather than in `core/` because a provider's field names
 * are the dialect's knowledge and the IR stays free of them. It is two functions
 * rather than one method on `Dialect` for two reasons, the second being the
 * stronger: a new method would break every third-party dialect, which
 * `WireSurface`'s open arm invites; and `Dialect` is per *dialect* while these
 * vocabularies are per *surface*, so one method could not tell `gemini.generate`
 * from `gemini.interactions` without a discriminator the caller has already
 * resolved.
 *
 * Both take `unknown` and never the borrowed wire types. Those come from Google's
 * own SDK by `import type` and must not appear in the emitted `.d.ts`, or it would
 * become a peer dependency of every consumer — see the header of
 * `wire.types.interactions.ts`, and the guard in `scripts/check-dist.mjs`.
 */

import type { HelixUsage } from '../../core/index.js';

/**
 * `usageMetadata` from `generateContent`, streaming or not.
 *
 * `toolUsePromptTokenCount` is an addend of `totalTokenCount` alongside prompt,
 * candidates and thoughts — not a slice of `promptTokenCount` — which is why the
 * IR needs somewhere to put it for the arithmetic to close.
 */
export function decodeGenerateUsage(raw: unknown): HelixUsage | undefined {
  const u = record(raw);
  if (!u) return undefined;

  return assemble({
    input: u.promptTokenCount,
    output: u.candidatesTokenCount,
    total: u.totalTokenCount,
    cached: u.cachedContentTokenCount,
    toolUse: u.toolUsePromptTokenCount,
    reasoning: u.thoughtsTokenCount,
  });
}

/**
 * The `usage` object of an Interaction — `body.usage` on a stored interaction,
 * `interaction.usage` on a stream event, or the `total_usage` an event carries in
 * its metadata.
 *
 * Same counters as `generateContent` under snake_case names, with one semantic
 * difference worth knowing before billing on it: here `total_tokens` is
 * documented as "prompt + responses + other internal tokens", so
 * `total_tool_use_tokens` is already inside the total rather than added to it.
 */
export function decodeInteractionUsage(raw: unknown): HelixUsage | undefined {
  const u = record(raw);
  if (!u) return undefined;

  return assemble({
    input: u.total_input_tokens,
    output: u.total_output_tokens,
    total: u.total_tokens,
    cached: u.total_cached_tokens,
    toolUse: u.total_tool_use_tokens,
    reasoning: u.total_thought_tokens,
  });
}

interface Counts {
  input: unknown;
  output: unknown;
  total: unknown;
  cached: unknown;
  toolUse: unknown;
  reasoning: unknown;
}

/**
 * The shared half: once the names are resolved, the two surfaces are identical.
 *
 * The three totals coerce to `0` because Gemini omits a counter rather than
 * sending a zero — a safety block has no `candidatesTokenCount` at all. The
 * detail buckets are attached only when non-empty, so a response that reports no
 * cached, tool-use or thought tokens still decodes to a bare three-field object.
 */
function assemble(counts: Counts): HelixUsage {
  const out: HelixUsage = {
    input_tokens: num(counts.input),
    output_tokens: num(counts.output),
    total_tokens: num(counts.total),
  };

  const input: NonNullable<HelixUsage['input_tokens_details']> = {};
  if (typeof counts.cached === 'number') input.cached_tokens = counts.cached;
  if (typeof counts.toolUse === 'number') {
    input.tool_use_tokens = counts.toolUse;
  }
  if (Object.keys(input).length > 0) out.input_tokens_details = input;

  if (typeof counts.reasoning === 'number') {
    out.output_tokens_details = { reasoning_tokens: counts.reasoning };
  }

  return out;
}

/**
 * `undefined` if and only if there was no object to read.
 *
 * The distinction is the whole point of the return type: an empty object still
 * decodes to `{0,0,0}`, but a missing one stays missing, so a caller can tell "no
 * usage was reported" from "nothing was spent".
 */
function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}
