/**
 * The Vertex AI surface of the Messages wire.
 *
 * Claude on Vertex AI (Google's "Claude Models on Google Cloud, Google managed")
 * takes the Messages API almost verbatim. Three things move, and all three are
 * in the request — the response and the SSE events are byte-identical to
 * Anthropic's own:
 *
 *   Anthropic   POST /v1/messages                     { model, …, stream }
 *               anthropic-version: 2023-06-01
 *   Vertex      POST /v1/models/{model}:rawPredict    { anthropic_version, … }
 *               POST /v1/models/{model}:streamRawPredict   when streaming
 *
 * The model goes to the URL, the version goes into the body as a field, and
 * streaming is chosen by the verb. Because the **body** changes, this is a
 * surface of the dialect and not a transport: a transport never reads or edits
 * a payload, and `CONCEPTS.md` states the rule this file follows — if the JSON
 * changes, it is the dialect's job.
 *
 * Everything else — `encodeMessagesBody`, `decodeMessagesResponse`, the stream
 * decoder — is reused untouched. This file is the delta, in both directions.
 */

import { HelixError } from '../../core/index.js';
import { PROVIDER, requireObjectBody } from './shared.js';

export const VERTEX_SURFACE = 'anthropic.vertex';

/**
 * The version Vertex expects **in the body**.
 *
 * `vertex-2023-10-16` is the value Google documents and the one Anthropic's own
 * `AnthropicVertex` client sends. The endpoint also accepts `2026-10-21`; a caller
 * who wants it sets `passthrough.anthropic_version`, which this module respects
 * rather than overwrites.
 */
export const VERTEX_API_VERSION = 'vertex-2023-10-16';

/** The field the version travels in, replacing the `anthropic-version` header. */
export const VERSION_FIELD = 'anthropic_version';

/**
 * Messages body → Vertex body.
 *
 * Drops `model` (it is in the URL now) and adds `anthropic_version` unless the
 * caller already put one there through passthrough. `stream` stays: the verb is
 * what Vertex routes on, but the SDK sends both and so does this.
 */
export function toVertexBody(body: Record<string, unknown>): Record<string, unknown> {
  const { model: _model, ...rest } = body;
  if (rest[VERSION_FIELD] === undefined) rest[VERSION_FIELD] = VERTEX_API_VERSION;
  return rest;
}

/**
 * Vertex body → Messages body, with the model the route carried.
 *
 * `anthropic_version` is removed rather than kept as passthrough: the IR has no
 * place for a version, the header equivalent is not decoded either, and a value
 * left in would resurface as a stray field when re-encoded for `/v1/messages`.
 * A `model` in the body, which Google's docs say to leave out, is refused rather
 * than silently preferred over the URL — two sources of truth that disagree are
 * a caller's bug, not a tie to break.
 */
export function fromVertexBody(body: unknown, model: string): Record<string, unknown> {
  const raw = requireObjectBody(body);
  if (raw.model !== undefined && raw.model !== model) {
    throw new HelixError({
      category: 'invalid_request',
      message:
        `The model in the URL ('${model}') and in the body ('${String(raw.model)}') ` +
        'disagree. On Vertex AI the model is named in the URL; leave it out of the body.',
      provider: PROVIDER,
    });
  }
  const { [VERSION_FIELD]: _version, ...rest } = raw;
  return { ...rest, model };
}
