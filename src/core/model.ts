/**
 * A model, normalised.
 *
 * Fields are drawn from what the captured fixtures actually contain, which is why
 * almost everything is optional: the three providers agree only on an identifier.
 *
 * | IR | OpenAI | Gemini |
 * |---|---|---|
 * | `id` | `id` | `name`, minus the `models/` prefix |
 * | `created_at` | `created` | — (absent) |
 * | `owned_by` | `owned_by` | — |
 * | `display_name` | — | `displayName` |
 * | `context_window` | — | `inputTokenLimit` |
 * | `max_output_tokens` | — | `outputTokenLimit` |
 *
 * The near-disjointness is the point: a consumer can rely on `id` and must treat
 * the rest as best-effort. Pretending otherwise would mean inventing values.
 */

import type { HelixObject } from './object.js';

export interface ModelInfo {
  /** Bare id, comparable across providers: `gpt-4o-mini`, `gemini-3.6-flash`. */
  id: string;
  object: typeof HelixObject.Model;
  /** `null` when the provider sends no creation date — Gemini does not. */
  created_at: number | null;
  owned_by?: string;
  display_name?: string;
  description?: string;
  context_window?: number;
  max_output_tokens?: number;
  /** Untouched provider entry, for anything not normalised above. */
  metadata?: { provider: string; raw: unknown };
}
