/**
 * OpenAI model payloads ⇄ `ModelInfo`.
 *
 * The thinnest mapping in the package, and the interesting part is what is
 * *missing*: OpenAI reports `id`, `created` and `owned_by`, and nothing else. No
 * context window, no display name, no capabilities. So most of `ModelInfo` stays
 * empty here and is populated only by Gemini — which is exactly why those fields
 * are optional rather than pretending to a common shape.
 */

import { HelixObject } from '../../core/index.js';
import type { ModelInfo, WireResponse } from '../../core/index.js';
import type { ModelBody } from './wire.types.js';
import { PROVIDER } from './shared.js';

/* ────────────────────────────── decode ────────────────────────────── */

export function decodeModelList(res: WireResponse): ModelInfo[] {
  const body = (res.body ?? {}) as Record<string, unknown>;
  const data = Array.isArray(body.data) ? body.data : [];

  return data
    .map((entry) => decodeModel(entry))
    .filter((model): model is ModelInfo => model !== null);
}

export function decodeModelGet(res: WireResponse): ModelInfo {
  const model = decodeModel(res.body);
  if (!model) {
    throw new Error('OpenAI returned a model payload with no id.');
  }
  return model;
}

function decodeModel(entry: unknown): ModelInfo | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const m = entry as Record<string, unknown>;
  if (typeof m.id !== 'string' || m.id === '') return null;

  const info: ModelInfo = {
    id: m.id,
    object: HelixObject.Model,
    created_at: typeof m.created === 'number' ? m.created : null,
    metadata: { provider: PROVIDER, raw: entry },
  };
  if (typeof m.owned_by === 'string') info.owned_by = m.owned_by;
  return info;
}

/* ────────────────────────────── encode ────────────────────────────── */

export function encodeModelList(models: ModelInfo[]): WireResponse {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: { object: 'list', data: models.map(encodeModel) },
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
 * Note the two defaults, both needed when the model came from another provider:
 *
 * - `created` is a required number on this wire, but Gemini sends no timestamp at
 *   all. `0` is the honest stand-in — a client reading it as an epoch gets 1970,
 *   which is visibly wrong rather than plausibly wrong.
 * - `owned_by` is always present on OpenAI. `'system'` is what OpenAI itself uses
 *   for models it does not attribute to a publisher.
 */
function encodeModel(model: ModelInfo): Record<string, unknown> {
  return {
    id: model.id,
    object: 'model',
    created: model.created_at ?? 0,
    owned_by: model.owned_by ?? 'system',
  };
}
