/**
 * The translators.
 *
 * Public API, not an internal detail: the parent project (Axium) imports these
 * directly to translate inside its HTTP routes, so breaking this contract is a
 * breaking change for it.
 */

import type { Dialect } from './dialect.js';
import { openaiDialect } from './openai/index.js';
import { geminiDialect } from './gemini/index.js';

export type { Dialect } from './dialect.js';
export { openaiDialect } from './openai/index.js';
export { geminiDialect } from './gemini/index.js';

/**
 * The registry.
 *
 * Still a partial record while `anthropic` is being written — better a compiler
 * error at the access site than a `dialects.anthropic` that types fine and is
 * `undefined` at runtime. It becomes a complete `Record<DialectName, Dialect>`
 * once the third one exists.
 */
export const dialects = {
  openai: openaiDialect,
  gemini: geminiDialect,
} satisfies Partial<Record<Dialect['name'], Dialect>>;
