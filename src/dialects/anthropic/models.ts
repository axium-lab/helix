/**
 * Anthropic model payloads ⇄ `ModelInfo`.
 *
 * The richest of the three model catalogues: a display name, both token limits,
 * a lifecycle and a capability tree. `ModelInfo` has homes for the first three;
 * the capability tree is one provider's shape and stays in `metadata.raw`.
 *
 * ```json
 * { "type": "model", "id": "claude-opus-5-5", "display_name": "Claude Opus 5.5",
 *   "created_at": "2026-09-21T00:00:00Z", "max_input_tokens": 1000000,
 *   "max_tokens": 128000, "capabilities": { … } }
 * ```
 */

import { HelixError, HelixObject } from '../../core/index.js';
import type { ModelInfo, WireResponse } from '../../core/index.js';
import { PROVIDER, record, toEpochSeconds, toRfc3339 } from './shared.js';

/* ────────────────────────────── decode ────────────────────────────── */

export function decodeModelList(res: WireResponse): ModelInfo[] {
  const body = record(res.body);
  const data = Array.isArray(body?.data) ? body.data : [];

  return data
    .map((entry) => decodeModel(entry))
    .filter((model): model is ModelInfo => model !== null);
}

export function decodeModelGet(res: WireResponse): ModelInfo {
  const model = decodeModel(res.body);
  if (!model) {
    throw new HelixError({
      category: 'server_error',
      message: 'Anthropic returned a model payload with no id.',
      provider: PROVIDER,
    });
  }
  return model;
}

function decodeModel(entry: unknown): ModelInfo | null {
  const m = record(entry);
  if (!m || typeof m.id !== 'string' || m.id === '') return null;

  const info: ModelInfo = {
    id: m.id,
    object: HelixObject.Model,
    created_at: toEpochSeconds(m.created_at),
    owned_by: PROVIDER,
    metadata: { provider: PROVIDER, raw: entry },
  };
  if (typeof m.display_name === 'string') info.display_name = m.display_name;
  if (typeof m.max_input_tokens === 'number') info.context_window = m.max_input_tokens;
  if (typeof m.max_tokens === 'number') info.max_output_tokens = m.max_tokens;
  return info;
}

/* ────────────────────────────── encode ────────────────────────────── */

export function encodeModelList(models: ModelInfo[]): WireResponse {
  const data = models.map(encodeModel);
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: {
      data,
      has_more: false,
      first_id: data[0]?.id ?? null,
      last_id: data[data.length - 1]?.id ?? null,
    },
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
 * `display_name` and `created_at` are required here and absent on the other
 * providers' models: the id stands in for the name, and the epoch for the date —
 * visibly wrong rather than plausibly wrong, the same choice the OpenAI encoder
 * makes with `created: 0`.
 */
function encodeModel(model: ModelInfo): Record<string, unknown> & { id: string } {
  return {
    type: 'model',
    id: model.id,
    display_name: model.display_name ?? model.id,
    created_at: toRfc3339(model.created_at),
    ...(model.context_window !== undefined && { max_input_tokens: model.context_window }),
    ...(model.max_output_tokens !== undefined && { max_tokens: model.max_output_tokens }),
  };
}
