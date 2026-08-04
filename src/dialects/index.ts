/**
 * The translators.
 *
 * Public API, not an internal detail: the parent project (Axium) imports these
 * directly to translate inside its HTTP routes, so breaking this contract is a
 * breaking change for it.
 *
 * The `dialects` registry lands once `openai` and `gemini` exist.
 */

export type { Dialect } from './dialect.js';
