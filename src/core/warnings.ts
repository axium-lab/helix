/**
 * Fidelity loss, made explicit.
 *
 * Cross-dialect translation is not lossless and cannot be: OpenAI's `logprobs`
 * has no Gemini equivalent, Gemini rejects inline file bytes, `parallel_tool_calls`
 * exists on one provider and not the others. Something has to happen to those
 * fields, and the only unacceptable answer is the one v0.1 gave — dropping them
 * silently, so the client never learns its parameters were ignored.
 *
 * So the policy is part of the interface, and losses come back as data.
 */

import type { WireRequest } from './wire.js';
import type { WireSurface } from './surface.js';

/**
 * `unsupported_param` — a request field the target cannot express.
 * `unsupported_content` — a content part it cannot carry (inline file to Gemini).
 * `lossy_conversion` — it was translated, but not exactly (a JSON Schema feature
 * the target's dialect of schemas does not have).
 * `dropped_passthrough` — an unrecognised field was not forwarded because the
 * target is a different dialect and forwarding would likely be rejected.
 */
export type HelixWarningCode =
  | 'unsupported_param'
  | 'unsupported_content'
  | 'lossy_conversion'
  | 'dropped_passthrough';

export interface HelixWarning {
  code: HelixWarningCode;
  /** Human-readable, safe to log or surface in a response header. */
  message: string;
  /** The IR field responsible, e.g. `top_k` or `input[2].content[0]`. */
  param?: string;
}

/**
 * What to do when the target cannot express something.
 *
 * `warn` is the default because it is the only option that is safe by default
 * *and* honest: the request still goes through, and the caller can find out what
 * changed. `ignore` suits same-dialect traffic where losses are impossible;
 * `throw` suits callers who would rather fail than send a subtly different
 * request than the one they were given.
 */
export interface EncodeOptions {
  onUnsupported?: 'ignore' | 'warn' | 'throw';
  /**
   * Which of the target dialect's surfaces to emit on.
   *
   * Without this, `encodeRequest` infers the surface from `op.source.surface` —
   * good enough while a same-dialect round trip was the only way to reach a
   * second surface, but there was no way to say "send this to Gemini's
   * Interactions API" when the request arrived as OpenAI chat.
   *
   * A surface belonging to another dialect is ignored rather than an error: the
   * field is a *preference*, and each dialect only recognises its own values.
   * That keeps one `EncodeOptions` usable across a fan-out to several providers.
   */
  surface?: WireSurface;
}

/**
 * The result of encoding a request.
 *
 * A wrapper rather than a bare `WireRequest`, purely so warnings have somewhere
 * to go. The cost is one destructure at every call site
 * (`const { wire } = encodeRequest(...)`); the benefit is that a lost parameter
 * is a value someone can act on instead of a silent behaviour change.
 */
export interface EncodedRequest {
  wire: WireRequest;
  /** Empty array, never `undefined`, so callers can iterate unconditionally. */
  warnings: HelixWarning[];
}
