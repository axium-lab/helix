/**
 * Gemini model payloads ⇄ `ModelInfo`.
 *
 * The opposite problem to OpenAI's: Gemini reports plenty — display name,
 * description, token limits, supported methods, sampling defaults — and **no
 * timestamp and no owner**. Between the two providers the union of fields is
 * almost disjoint, which is why `ModelInfo` requires only `id`.
 *
 * ---
 *
 * ## Tolerant in, canonical out
 *
 * This is the one place where the two endpoints serving this dialect disagree on
 * a **body** rather than on an address. Listing models returns:
 *
 *   AI Studio   { models:          [{ name: 'models/gemini-3.6-flash', … }] }
 *   Enterprise  { publisherModels: [{ name: 'publishers/google/models/…' }] }
 *
 * So `decodeModelList` accepts either envelope, and `encodeModelList` keeps
 * emitting only the AI Studio one. That asymmetry is deliberate in that
 * direction: a proxy fronting Gemini Enterprise serves clients that speak the AI Studio
 * shape, since no client speaks "Gemini Enterprise" as a format distinct from Gemini.
 *
 * It is also the pattern this dialect already uses — `normalize()` in
 * `routes.ts` accepts both `/v1` and `/v1beta` inbound and emits `v1beta`
 * outbound, for the same reason. Postel on decode, one canonical shape on encode.
 *
 * **Why this is not a `WireSurface`.** A surface cannot express it: in proxy mode
 * `op.source.surface` records where the request *came from*, never which endpoint
 * answered — it reads `'openai.chat'` while the upstream is Gemini. So a surface
 * could never tell this decoder that a body came from Gemini Enterprise, and
 * forgetting to set one would fail silently, since an unrecognised envelope
 * decodes to `[]`.
 *
 * A `gemini.enterpriseModels` surface *does* become the right answer the day
 * Helix has to **serve** an Enterprise-shaped API to an Enterprise client. That
 * is an `encode` concern, where `op.source.surface` genuinely carries the answer,
 * and it would also need `matchRoute` to recognise those paths inbound. Until
 * then, this comment exists so the question is not re-litigated.
 */

import { HelixObject } from '../../core/index.js';
import type { ModelInfo, WireResponse } from '../../core/index.js';
import { PROVIDER } from './shared.js';
import { stripModelPrefix } from './routes.js';

/* ────────────────────────────── decode ────────────────────────────── */

export function decodeModelList(res: WireResponse): ModelInfo[] {
  const body = (res.body ?? {}) as Record<string, unknown>;
  // Enterprise names the collection after what it holds; AI Studio after the
  // resource. Checked in that order because only Enterprise sends
  // `publisherModels`, so a server sending both could only be AI Studio with an
  // extra field.
  const entries = body.publisherModels ?? body.models;
  const models = Array.isArray(entries) ? entries : [];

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
