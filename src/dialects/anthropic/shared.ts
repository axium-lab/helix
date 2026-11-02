/**
 * Helpers for the Anthropic dialect.
 *
 * Deliberately a sibling of `openai/shared.ts` rather than something shared with
 * it: dialects must not learn about each other, and what is common here is small
 * enough that duplicating it costs less than the coupling would.
 */

import { HelixError } from '../../core/index.js';
import type {
  EncodeOptions,
  HelixWarning,
  InputMessage,
} from '../../core/index.js';

export const PROVIDER = 'anthropic';

/**
 * The API version this dialect writes by default.
 *
 * `2023-06-01` rather than `2026-10-21`, and the choice is the whole reason this
 * constant exists: on the newer version a request carrying `temperature`, `top_p`
 * or `top_k` is a 400 on every model, and a translated OpenAI or Gemini request
 * routinely carries one of them. The older version keeps them where the model
 * accepts them and ignores nothing else of consequence — every current endpoint
 * (Messages, Models, Files) behaves the same on both.
 *
 * `AnthropicTransport` can override it per endpoint with `apiVersion`.
 */
export const DEFAULT_API_VERSION = '2023-06-01';

/** The header the version travels in. Lowercase, per the `WireRequest` contract. */
export const VERSION_HEADER = 'anthropic-version';

/**
 * Anthropic requires `max_tokens` and the IR does not, so a request arriving
 * without one needs a value. 8192 is accepted by every active model and large
 * enough that a translated chat request is not cut off mid-sentence; a caller
 * who wants the model's ceiling sets `max_output_tokens` explicitly.
 */
export const DEFAULT_MAX_TOKENS = 8192;

/**
 * Recovers the function name for a tool result by finding the call it answers.
 *
 * Anthropic correlates by `tool_use_id` alone, like OpenAI, so the name has to be
 * reconstructed at decode time for Gemini's sake (**asymmetry 1**).
 */
export function findToolCallName(
  messages: InputMessage[],
  toolCallId: string,
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    for (const part of messages[i]?.content ?? []) {
      if (part.type === 'tool_call' && part.id === toolCallId) return part.name;
    }
  }
  return undefined;
}

export interface Warner {
  warn(code: HelixWarning['code'], message: string, param: string): void;
  readonly warnings: HelixWarning[];
}

export type Warn = Warner['warn'];

/** Applies the `onUnsupported` policy. `warn` is the default. */
export function createWarner(opts?: EncodeOptions): Warner {
  const mode = opts?.onUnsupported ?? 'warn';
  const warnings: HelixWarning[] = [];

  return {
    warnings,
    warn(code, message, param) {
      if (mode === 'ignore') return;
      if (mode === 'throw') {
        throw new HelixError({
          category: 'invalid_request',
          message,
          provider: PROVIDER,
          meta: { param },
        });
      }
      warnings.push({ code, message, param });
    },
  };
}

export function requireObjectBody(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null) {
    throw new HelixError({
      category: 'invalid_request',
      message: 'Request body must be a JSON object.',
      provider: PROVIDER,
    });
  }
  return body as Record<string, unknown>;
}

export function requireModel(body: Record<string, unknown>): string {
  if (typeof body.model !== 'string' || body.model === '') {
    throw new HelixError({
      category: 'invalid_request',
      message: "Missing required parameter: 'model'.",
      provider: PROVIDER,
    });
  }
  return body.model;
}

export function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

/**
 * A string that parses as JSON becomes the parsed value; anything else stays a
 * string. Used on tool results, which arrive as text on this wire and as objects
 * on Gemini — the IR keeps whichever is truer to the data.
 */
export function parseMaybeJson(text: string): unknown {
  if (text === '') return '';
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** RFC 3339 → epoch seconds, the IR's timestamp unit. `null` when unparseable. */
export function toEpochSeconds(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/** Epoch seconds → RFC 3339, which is what this wire reports timestamps in. */
export function toRfc3339(seconds: number | null): string {
  return new Date((seconds ?? 0) * 1000).toISOString();
}
