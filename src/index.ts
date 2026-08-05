/**
 * Helix — dialect translation across LLM providers, plus a provider-agnostic SDK.
 *
 * Two consumers, one engine:
 *
 * - **Axium** imports `dialects` to translate between wire formats inside its HTTP
 *   routes. Helix has no server of its own.
 * - **Applications** will import the `Helix` class, once `transports/` and the SDK
 *   facade exist.
 *
 * Subpath exports are also available and are the better choice for the first
 * case: `@axium-lab/helix/dialects` and `@axium-lab/helix/core` avoid pulling in
 * the SDK facade.
 */

export * from './core/index.js';
export * from './dialects/index.js';
export * from './transports/index.js';
export * from './sdk/index.js';
