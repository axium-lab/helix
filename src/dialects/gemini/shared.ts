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

export type Warn = Warner['warn'];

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

/**
 * **The asymmetry that only appeared while writing `request.ts`.** Gemini accepts
 * a *subset* of OpenAPI Schema, not full JSON Schema, and **rejects the request
 * outright** on unknown keys — `additionalProperties`, `$schema`, `$ref` and
 * `strict` among them.
 *
 * OpenAI's structured-output docs actively recommend `additionalProperties:
 * false`, so a schema copied straight from an OpenAI example is a 400 on Gemini.
 * Passing it through unchanged would be a translation that fails for reasons the
 * caller cannot see, so the keys are stripped and reported.
 *
 * Lives here rather than in `request.ts` because both Gemini surfaces send
 * schemas to the same backend and hit the same restriction — `generateContent`
 * through `responseSchema` and `tools[].functionDeclarations[].parameters`,
 * Interactions through `response_format` and `tools[].parameters`.
 */
const UNSUPPORTED_SCHEMA_KEYS = new Set([
  'additionalProperties',
  '$schema',
  '$id',
  '$ref',
  'strict',
  'definitions',
  '$defs',
]);

export function sanitiseSchema(schema: object, warn: Warn): object {
  const dropped: string[] = [];
  const clean = walk(schema, dropped);

  if (dropped.length > 0) {
    warn(
      'lossy_conversion',
      `Gemini accepts a subset of OpenAPI Schema and rejects unknown keys; removed ${[
        ...new Set(dropped),
      ].join(', ')}.`,
      'schema',
    );
  }
  return clean;
}

function walk(value: unknown, dropped: string[]): never | object {
  if (Array.isArray(value)) {
    return value.map((v) => walk(v, dropped)) as unknown as object;
  }
  if (typeof value !== 'object' || value === null) {
    return value as unknown as object;
  }

  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) {
      dropped.push(key);
      continue;
    }
    out[key] =
      typeof child === 'object' && child !== null ? walk(child, dropped) : child;
  }
  return out;
}
