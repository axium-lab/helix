/**
 * The response IR.
 *
 * Mirrors `request.ts` on purpose: an output part has the same shape as the
 * equivalent input part, because a turn's output becomes the next turn's input.
 * If the two diverged, every consumer would have to convert between them just to
 * continue a conversation.
 *
 * That is why tool calls are content *parts* here rather than top-level items,
 * even though OpenAI's Responses API models them as separate items.
 */

import type { HelixObject } from './object.js';

/** Generated text. */
export interface OutputText {
  type: 'output_text';
  text: string;
}

/**
 * The model declining, **with words**.
 *
 * Only present when the provider supplies refusal text — which OpenAI does and
 * Gemini does not (**asymmetry 4**). A Gemini refusal arrives as
 * `finishReason: "SAFETY"` with no content at all, so the refusal fact lives in
 * `finish_reason` and this part is the optional extra. An IR that required this
 * part to represent a refusal could not represent Gemini's.
 */
export interface OutputRefusal {
  type: 'refusal';
  refusal: string;
}

/**
 * A tool the model wants called.
 *
 * Field-for-field identical to `InputToolCall`, so replaying it as context in the
 * next request is a move, not a conversion. `raw_arguments` preserves OpenAI's
 * exact argument string for the same round-trip fidelity reason.
 */
export interface OutputToolCall {
  type: 'tool_call';
  id: string;
  name: string;
  arguments: unknown;
  raw_arguments?: string;
  /**
   * Opaque token the provider requires echoed back when this call is replayed.
   *
   * The same idea as `OutputReasoning.signature`, but it belongs to the *call*
   * rather than to a reasoning block, because that is where Gemini puts it:
   * `thoughtSignature` is a **sibling key of `functionCall`** inside one part, not
   * a field of a separate thought. Measured against `gemini-3.6-flash` on
   * 2026-08-10 — replaying the call without it answers `400 Function call is
   * missing a thought_signature in functionCall parts`, and the `id` makes no
   * difference either way.
   *
   * Note it is **not** used on Gemini's Interactions surface, which carries the
   * signature on a `thought` step and reads it into `InputReasoning` instead.
   * Never synthesise one.
   */
  signature?: string;
}

/**
 * Model reasoning, where the provider exposes it.
 *
 * Anthropic emits `thinking` content blocks, OpenAI emits `reasoning` items,
 * Gemini reports thinking token counts. `text` is optional because some
 * providers bill for reasoning without revealing it.
 */
export interface OutputReasoning {
  type: 'reasoning';
  text?: string;
  /** Opaque token some providers require to be echoed back on the next turn. */
  signature?: string;
}

export type OutputContentPart =
  | OutputText
  | OutputRefusal
  | OutputToolCall
  | OutputReasoning;

export interface OutputMessage {
  type: 'message';
  id: string;
  /** Always `assistant`; Gemini's `model` is normalised away (asymmetry 5). */
  role: 'assistant';
  content: OutputContentPart[];
  status?: 'in_progress' | 'completed' | 'incomplete';
}

/**
 * A union of one, kept as a union so adding kinds later is not a shape change.
 */
export type OutputItem = OutputMessage;

/** `queued` collapses into `in_progress`; `cancelled` into `failed`. */
export type HelixResponseStatus =
  | 'completed'
  | 'incomplete'
  | 'in_progress'
  | 'failed';

/**
 * Why generation stopped.
 *
 * **`tool_use` cannot be read off the provider's finish reason** (**asymmetry
 * 3**). OpenAI sets `finish_reason: "tool_calls"`, but Gemini leaves
 * `finishReason: "STOP"` and the only evidence is a `functionCall` part. Dialects
 * must derive this by inspecting the parts, never by trusting the field.
 *
 * `refusal` is the model declining; `content_filter` is the platform blocking.
 * Gemini's `SAFETY` maps to `content_filter` — it is the system's judgement, not
 * the model's, and it comes with no text.
 */
export type HelixFinishReason =
  | 'end_turn'
  | 'max_tokens'
  | 'stop_sequence'
  | 'tool_use'
  | 'content_filter'
  | 'refusal'
  | 'context_window_exceeded'
  | 'error';

/**
 * Token accounting, normalised (**asymmetry 8**).
 *
 * OpenAI: `prompt_tokens` / `completion_tokens` / `total_tokens`.
 * Gemini: `promptTokenCount` / `candidatesTokenCount` / `totalTokenCount`.
 *
 * All three counts are required and default to `0`, because providers omit
 * fields rather than sending zeros — Gemini's refusal fixture has no
 * `candidatesTokenCount` at all, since nothing was generated. Making them
 * optional would push that `?? 0` onto every consumer. `emptyUsage()` in
 * `usage.ts` builds that zero value for the decoders that need one.
 *
 * `tool_use_tokens` is the one provider field that earned a home here instead of
 * being left to `metadata.raw`. It is a plain scalar rather than one provider's
 * shape; both Gemini surfaces report it (`toolUsePromptTokenCount` on
 * `generateContent`, `total_tool_use_tokens` on Interactions); and it sits under
 * `input_tokens_details` because Google counts it as input — "the number of
 * tokens in the results from tool executions, which are provided back to the
 * model as input". Without it the spend cannot be attributed: on
 * `generateContent` the documented `totalTokenCount` is the sum of prompt,
 * candidates, tool-use **and** thoughts, so `input_tokens + output_tokens` does
 * not reconcile with `total_tokens` and the difference has no name. OpenAI
 * exposes no equivalent, so the gemini → openai direction drops it.
 *
 * The per-modality breakdown arrays have no home here **by choice**: they are one
 * provider's shape, and they remain available in `metadata.raw`. That is
 * `promptTokensDetails`, `candidatesTokensDetails` and
 * `toolUsePromptTokensDetails` on `generateContent`, and
 * `input_tokens_by_modality`, `output_tokens_by_modality`,
 * `tool_use_tokens_by_modality` and `cached_tokens_by_modality` on Interactions.
 */
export interface HelixUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  input_tokens_details?: {
    cached_tokens?: number;
    tool_use_tokens?: number;
    audio_tokens?: number;
  };
  output_tokens_details?: {
    reasoning_tokens?: number;
    audio_tokens?: number;
  };
}

/**
 * The untouched provider payload, plus who sent it.
 *
 * Replaces v0.1's `Partial<Record<HelixProviderKind, unknown>>`, which forced
 * this public type to know the closed list of providers and so could not admit
 * one added from outside.
 */
export interface HelixResponseMetadata {
  provider: string;
  raw: unknown;
}

export interface HelixResponse {
  id: string;
  object: typeof HelixObject.Response;
  /** `null` when the provider sends no timestamp — Gemini sends none. */
  created_at: number | null;
  completed_at: number | null;
  status: HelixResponseStatus;
  finish_reason: HelixFinishReason | null;
  error: unknown | null;
  model: string;
  /**
   * **Can be empty.** A Gemini safety block returns a candidate with no
   * `content` key whatsoever, so there is nothing to put here. This is the case
   * `noUncheckedIndexedAccess` exists to keep honest.
   */
  output: OutputItem[];
  /** Every `output_text` part concatenated. `''` when there is no text. */
  output_text: string;
  usage: HelixUsage;
  metadata: HelixResponseMetadata;
}
