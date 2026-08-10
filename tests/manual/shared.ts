/**
 * Shared by every file in the manual tier.
 *
 * Not a `.test.ts`, so it is never collected as a suite — it exists so that the
 * scratchpad files stay about what you are actually poking at, and so that a key
 * name or a retired model gets fixed in one place instead of five.
 *
 * The tier itself is switched on by `HELIX_MANUAL=1`, which `npm run test:manual`
 * sets. Without it `vitest.config.ts` does not even include this directory, so
 * neither `npm test` nor CI can reach these files by accident.
 */

import { Helix, OpenAITransport, GeminiTransport } from '@axium-lab/helix';
import type { HelixWarning } from '@axium-lab/helix';

/**
 * `HELIX_*` is what the integration tier reads, so one entry in
 * `.env.test.local` serves both. The unprefixed names are a fallback, for
 * pasting a key in without thinking about conventions.
 */
export const OPENAI_KEY =
  process.env.OPENAI_API_KEY ?? process.env.HELIX_OPENAI_API_KEY ?? '';
export const GEMINI_KEY =
  process.env.GEMINI_API_KEY ?? process.env.HELIX_GEMINI_API_KEY ?? '';

/** Each provider skips on its own: one key configured runs one half. */
export const NO_OPENAI_KEY = OPENAI_KEY === '';
export const NO_GEMINI_KEY = GEMINI_KEY === '';

export const OPENAI_MODEL = 'gpt-4o-mini';

/**
 * `models.list()` is not a whitelist: Google keeps retired models in the
 * catalogue and then answers `is no longer available` to generateContent. Both
 * `gemini-2.0-flash` and `gemini-2.5-flash` are listed and both 404 for a recent
 * project. `gemini-flash-latest` is the alias that never goes stale, at the cost
 * of not pinning a version.
 */
export const GEMINI_MODEL = 'gemini-3.6-flash';

export const TIMEOUT_MS = 60_000;

/**
 * A `Helix` plus the warnings it produced.
 *
 * Encoding losses are opt-in — they arrive through `onWarning`, not as a throw —
 * so a scratchpad that does not collect them cannot see what a provider quietly
 * could not express. Here they accumulate for the whole file.
 */
export interface Probe {
  helix: Helix;
  warnings: HelixWarning[];
}

export function openaiProbe(): Probe {
  const warnings: HelixWarning[] = [];
  return {
    helix: new Helix({
      transport: new OpenAITransport({ apiKey: OPENAI_KEY }),
      onWarning: (w) => warnings.push(...w),
    }),
    warnings,
  };
}

export function geminiProbe(): Probe {
  const warnings: HelixWarning[] = [];
  return {
    helix: new Helix({
      transport: new GeminiTransport({ apiKey: GEMINI_KEY }),
      onWarning: (w) => warnings.push(...w),
    }),
    warnings,
  };
}

/**
 * The same endpoint and the same dialect, pointed at the Interactions API.
 *
 * Only `encodeOptions.surface` differs from `geminiProbe`, which is the whole
 * shape of the opt-in: `generateContent` stays the default and nothing an existing
 * caller does changes.
 */
export function geminiInteractionsProbe(): Probe {
  const warnings: HelixWarning[] = [];
  return {
    helix: new Helix({
      transport: new GeminiTransport({ apiKey: GEMINI_KEY }),
      encodeOptions: { surface: 'gemini.interactions' },
      onWarning: (w) => warnings.push(...w),
    }),
    warnings,
  };
}
