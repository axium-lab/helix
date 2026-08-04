/**
 * Helpers common to both OpenAI surfaces.
 *
 * `chat/completions` and `/responses` differ in structure but share their
 * conventions: arguments as JSON strings, text that may be a bare string or an
 * array of parts, tool results that carry an id but no function name.
 */

import { HelixError } from '../../core/index.js';
import type {
  EncodeOptions,
  HelixWarning,
  InputMessage,
} from '../../core/index.js';

export const PROVIDER = 'openai';

/**
 * Both surfaces send tool payloads as strings while Gemini sends objects, and the
 * IR keeps whichever is truer to the data. A string that parses as JSON becomes
 * the parsed value so any dialect can use it; anything else stays a string.
 */
export function parseMaybeJson(text: string): unknown {
  if (text === '') return '';
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Collapses a string-or-parts content field down to plain text. */
export function flattenText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  return content
    .map((p) => {
      if (typeof p === 'string') return p;
      if (typeof p === 'object' && p !== null) {
        const part = p as Record<string, unknown>;
        if (typeof part.text === 'string') return part.text;
      }
      return '';
    })
    .join('');
}

/**
 * Recovers the function name for a tool result by finding the call it answers.
 *
 * **Asymmetry 1.** Neither OpenAI surface sends the name alongside the result —
 * only an id — but it is the sole thing Gemini can correlate on, so it has to be
 * reconstructed at decode time or the information is gone.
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

/**
 * Applies the `onUnsupported` policy.
 *
 * `warn` is the default: the request still goes out and the caller can find out
 * what changed. `throw` suits callers who would rather fail than send a subtly
 * different request than the one they were handed.
 */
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

/** Guards the entry point of both decoders. */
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
