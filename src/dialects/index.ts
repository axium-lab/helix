/**
 * The translators.
 *
 * Public API, not an internal detail: the parent project (Axium) imports these
 * directly to translate inside its HTTP routes, so breaking this contract is a
 * breaking change for it.
 */

import type { Dialect } from './dialect.js';
import { openaiDialect } from './openai/index.js';

export type { Dialect } from './dialect.js';
export { openaiDialect } from './openai/index.js';

/**
 * The registry.
 *
 * Typed as a partial record while `anthropic` and `gemini` are still being
 * written — better a compiler error at the access site than a `dialects.gemini`
 * that types fine and is `undefined` at runtime. It becomes a complete
 * `Record<DialectName, Dialect>` once all three exist.
 */
export const dialects = {
  openai: openaiDialect,
} satisfies Partial<Record<Dialect['name'], Dialect>>;
