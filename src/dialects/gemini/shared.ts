/**
 * Helpers for the Gemini dialect.
 *
 * Deliberately a sibling of the OpenAI one rather than something shared between
 * them: dialects must not learn about each other, and the only genuinely common
 * piece is the warning policy, which is small enough that duplicating its wiring
 * costs less than the coupling would.
 */

import { HelixError } from '../../core/index.js';
import type { EncodeOptions, HelixWarning } from '../../core/index.js';

export const PROVIDER = 'gemini';

/**
 * Gemini sends tool arguments as objects, so this is only needed for the reverse
 * direction: when the IR carries `raw_arguments` from an OpenAI-shaped source and
 * no parsed form.
 */
export function parseMaybeJson(text: string): unknown {
  if (text === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export interface Warner {
  warn(code: HelixWarning['code'], message: string, param: string): void;
  readonly warnings: HelixWarning[];
}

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
