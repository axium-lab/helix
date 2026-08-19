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
 * The usage mappers, one per surface.
 *
 * The exception to "only the translators are public": a caller that proxies a
 * stream through verbatim holds the provider's usage object but no
 * `DecodedRequest`, so `decodeResponse` is out of reach and `decodeRequest`
 * throws on requests it is forwarding fine. These give it the vocabulary alone.
 * Each dialect's `usage.ts` carries the reasoning.
 */
export {
  decodeGenerateUsage,
  decodeInteractionUsage,
} from './gemini/usage.js';
export { decodeChatUsage, decodeResponsesUsage } from './openai/usage.js';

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
