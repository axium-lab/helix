/**
 * Gemini model payloads ⇄ `ModelInfo`.
 *
 * The opposite problem to OpenAI's: Gemini reports plenty — display name,
 * description, token limits, supported methods, sampling defaults — and **no
 * timestamp and no owner**. Between the two providers the union of fields is
 * almost disjoint, which is why `ModelInfo` requires only `id`.
 */

import { HelixObject } from '../../core/index.js';
import type { ModelInfo, WireResponse } from '../../core/index.js';
import { PROVIDER } from './shared.js';
import { stripModelPrefix } from './routes.js';

/* ────────────────────────────── decode ────────────────────────────── */

export function decodeModelList(res: WireResponse): ModelInfo[] {
  const body = (res.body ?? {}) as Record<string, unknown>;
  const models = Array.isArray(body.models) ? body.models : [];

  return models
    .map((entry) => decodeModel(entry))
    .filter((model): model is ModelInfo => model !== null);
}

export function decodeModelGet(res: WireResponse): ModelInfo {
  const model = decodeModel(res.body);
  if (!model) {
    throw new Error('Gemini returned a model payload with no name.');
  }
  return model;
}

function decodeModel(entry: unknown): ModelInfo | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const m = entry as Record<string, unknown>;
  if (typeof m.name !== 'string' || m.name === '') return null;

  const info: ModelInfo = {
    // `models/gemini-3.6-flash` on the wire; the bare id in the IR, so it compares
    // with OpenAI's `gpt-4o-mini`.
    id: stripModelPrefix(m.name),
    object: HelixObject.Model,
    // Gemini sends no creation date anywhere in its model payloads.
    created_at: null,
    metadata: { provider: PROVIDER, raw: entry },
  };

  if (typeof m.displayName === 'string') info.display_name = m.displayName;
  if (typeof m.description === 'string') info.description = m.description;
  if (typeof m.inputTokenLimit === 'number') {
    info.context_window = m.inputTokenLimit;
  }
  if (typeof m.outputTokenLimit === 'number') {
    info.max_output_tokens = m.outputTokenLimit;
  }
  return info;
}

/* ────────────────────────────── encode ────────────────────────────── */

export function encodeModelList(models: ModelInfo[]): WireResponse {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: { models: models.map(encodeModel) },
  };
}

export function encodeModelGet(model: ModelInfo): WireResponse {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: encodeModel(model),
  };
}

/**
 * Re-adds the `models/` prefix the IR strips, and emits only the fields we
 * actually hold.
 *
 * Nothing is invented for the rest: a model that came from OpenAI has no
 * `inputTokenLimit`, and guessing one would be worse than omitting it — a client
 * reading a fabricated context window would size its prompts against a lie.
 */
function encodeModel(model: ModelInfo): Record<string, unknown> {
  return {
    name: `models/${model.id}`,
    ...(model.display_name !== undefined && { displayName: model.display_name }),
    ...(model.description !== undefined && { description: model.description }),
    ...(model.context_window !== undefined && {
      inputTokenLimit: model.context_window,
    }),
    ...(model.max_output_tokens !== undefined && {
      outputTokenLimit: model.max_output_tokens,
    }),
  };
}
