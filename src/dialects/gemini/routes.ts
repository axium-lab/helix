/**
 * Path ↔ operation for Gemini, both directions.
 *
 * This is where Gemini diverges most from OpenAI, and why `encodeRequest` was
 * specified to return a whole `WireRequest` rather than just a body. Two things
 * that live in the body on OpenAI live in the **URI** here:
 *
 * - **The model.** `/v1beta/models/gemini-3.6-flash:generateContent`, not
 *   `body.model`.
 * - **Streaming.** A different custom method, `:streamGenerateContent`, not
 *   `body.stream: true`.
 *
 * So a route match carries data (`model`, `stream`) that OpenAI's does not, and
 * building the path requires knowing both.
 */

import type { HttpMethod, WireSurface } from '../../core/index.js';

export type RouteMatch =
  | {
      operation: 'responses.create';
      surface: Extract<WireSurface, 'gemini.generate'>;
      model: string;
      stream: boolean;
    }
  /**
   * Interactions undoes both of the quirks above: one fixed path, with the model
   * and `stream` back in the body where OpenAI has always kept them. So this arm
   * carries **no data at all** — everything the route needed to encode lives in
   * the body again.
   */
  | {
      operation: 'responses.create';
      surface: Extract<WireSurface, 'gemini.interactions'>;
    }
  /** The three lifecycle verbs, which only Interactions serves. */
  | {
      operation: 'responses.get' | 'responses.cancel' | 'responses.delete';
      surface: Extract<WireSurface, 'gemini.interactions'>;
      responseId: string;
    }
  | { operation: 'models.list'; surface: 'gemini.models' }
  | { operation: 'models.get'; surface: 'gemini.models'; model: string }
  | { operation: 'files.create'; surface: 'gemini.files' }
  | { operation: 'files.list'; surface: 'gemini.files' }
  | { operation: 'files.get'; surface: 'gemini.files'; fileId: string }
  | { operation: 'files.delete'; surface: 'gemini.files'; fileId: string };

const API_VERSION = 'v1beta';
/** Google's custom-method separator: `resource:verb`. */
const VERB_SEPARATOR = ':';

/**
 * Strips the query string, a trailing slash, and a leading `/v1beta` or `/v1`.
 *
 * Both versions serve the same surface and are used interchangeably in the wild,
 * so both are accepted on the way in. `v1beta` is what goes out, since it is
 * where new features land first.
 */
function normalize(path: string): string {
  const withoutQuery = path.split('?')[0] ?? '';
  const trimmed =
    withoutQuery.length > 1 && withoutQuery.endsWith('/')
      ? withoutQuery.slice(0, -1)
      : withoutQuery;

  for (const version of [API_VERSION, 'v1']) {
    if (trimmed.startsWith(`/${version}/`)) return trimmed.slice(version.length + 1);
  }
  return trimmed;
}

/**
 * Reduces any of Google's three namings of a model to the bare id.
 *
 * Gemini is inconsistent with itself: `models.list` returns
 * `name: "models/gemini-3.6-flash"`, but the generation URI takes the bare id
 * after `/models/`. The IR stores the bare form so `model` is interchangeable
 * with OpenAI's `gpt-4o-mini`, and this dialect re-adds the prefix where the wire
 * wants it.
 *
 * Gemini Enterprise adds a third naming for the same thing, and this is where all three
 * are normalised:
 *
 *   models/gemini-3.6-flash
 *   publishers/google/models/gemini-3.6-flash
 *   projects/p/locations/us-central1/publishers/google/models/gemini-3.6-flash
 *
 * **Any publisher, not just `google`** — Gemini Enterprise's Model Garden serves
 * `publishers/meta/models/llama-…`, and hardcoding `google` would leave those ids
 * mangled.
 *
 * Anchored regexes rather than "take the last segment": a model id is opaque and
 * the bare form is what the IR compares on, so trimming by position would corrupt
 * any id that itself contains a slash.
 */
const MODEL_PREFIX =
  /^(?:projects\/[^/]+\/locations\/[^/]+\/)?(?:publishers\/[^/]+\/)?models\//;

export function stripModelPrefix(model: string): string {
  return model.replace(MODEL_PREFIX, '');
}

/**
 * File ids have the same shape problem as models: `files/abc123` on the wire, a
 * bare segment in the path.
 *
 * Unlike models, the **prefixed form is canonical** and the IR keeps it. A file id
 * is opaque — `file-…` on OpenAI, `files/…` here, `gs://…` on Gemini
 * Enterprise — so nothing should ever parse it, and normalising it away would
 * only invite that.
 */
export function stripFilePrefix(fileId: string): string {
  return fileId.startsWith('files/') ? fileId.slice('files/'.length) : fileId;
}

/**
 * Uploads live outside the versioned API surface.
 *
 * `/upload/v1beta/files` puts a segment **before** the version, which is why the
 * normaliser below cannot reach it and it is matched separately.
 */
const UPLOAD_PATH = `/upload/${API_VERSION}/files`;

/** The Interactions collection. One path, unlike `generateContent`'s per-model URIs. */
const INTERACTIONS_PATH = '/interactions';

/**
 * Cancel is `/interactions/{id}/cancel` — a plain path **segment**, not the
 * `resource:verb` custom method Google uses elsewhere in this same API. Worth
 * stating because `:cancel` is the form you would predict from
 * `:generateContent`, and it 404s.
 */
const CANCEL_SEGMENT = '/cancel';

/**
 * The interaction id out of `/interactions/{id}` or `/interactions/{id}/cancel`.
 *
 * Cannot reuse `idAfter` below: that one rejects any id containing `/`, which is
 * exactly what the cancel route has after the id. Returns the id and whether the
 * cancel segment followed, so the caller resolves both routes in one pass.
 *
 * Ids look like `v1_ChdPU0F4YWFtNkFwS2kxZThQ…` — base64url, so `-` and `_` are
 * expected and only `/` is structural.
 */
function parseInteractionPath(
  path: string,
): { id: string; cancel: boolean } | null {
  if (!path.startsWith(`${INTERACTIONS_PATH}/`)) return null;

  const rest = path.slice(INTERACTIONS_PATH.length + 1);
  if (rest === '') return null;

  if (rest.endsWith(CANCEL_SEGMENT)) {
    const id = rest.slice(0, -CANCEL_SEGMENT.length);
    return id === '' || id.includes('/') ? null : { id, cancel: true };
  }
  return rest.includes('/') ? null : { id: rest, cancel: false };
}

export function matchRoute(method: HttpMethod, path: string): RouteMatch | null {
  // Checked before normalising: the upload path carries a segment ahead of the
  // version, so stripping the version would not leave anything recognisable.
  if (method === 'POST' && stripQuery(path).startsWith(UPLOAD_PATH)) {
    return { operation: 'files.create', surface: 'gemini.files' };
  }

  const p = normalize(path);

  if (method === 'DELETE') {
    const interaction = parseInteractionPath(p);
    if (interaction && !interaction.cancel) {
      return {
        operation: 'responses.delete',
        surface: 'gemini.interactions',
        responseId: interaction.id,
      };
    }

    const fileId = idAfter(p, '/files/');
    return fileId
      ? { operation: 'files.delete', surface: 'gemini.files', fileId }
      : null;
  }

  if (method === 'POST') {
    // Checked ahead of the `/models/` guard below, which would otherwise reject
    // every Interactions route — the collection path shares no prefix with it.
    if (p === INTERACTIONS_PATH) {
      return { operation: 'responses.create', surface: 'gemini.interactions' };
    }
    const interaction = parseInteractionPath(p);
    if (interaction?.cancel) {
      return {
        operation: 'responses.cancel',
        surface: 'gemini.interactions',
        responseId: interaction.id,
      };
    }

    if (!p.startsWith('/models/')) return null;

    const rest = p.slice('/models/'.length);
    const separator = rest.lastIndexOf(VERB_SEPARATOR);
    if (separator <= 0) return null;

    const model = rest.slice(0, separator);
    const verb = rest.slice(separator + 1);
    if (model === '' || model.includes('/')) return null;

    if (verb === 'generateContent') {
      return {
        operation: 'responses.create',
        surface: 'gemini.generate',
        model,
        stream: false,
      };
    }
    if (verb === 'streamGenerateContent') {
      return {
        operation: 'responses.create',
        surface: 'gemini.generate',
        model,
        stream: true,
      };
    }
    // countTokens, embedContent, batchGenerateContent and friends are out of scope.
    return null;
  }

  if (method === 'GET') {
    if (p === '/models') {
      return { operation: 'models.list', surface: 'gemini.models' };
    }
    const interaction = parseInteractionPath(p);
    if (interaction && !interaction.cancel) {
      return {
        operation: 'responses.get',
        surface: 'gemini.interactions',
        responseId: interaction.id,
      };
    }
    if (p === '/files') {
      return { operation: 'files.list', surface: 'gemini.files' };
    }
    const model = p.startsWith('/models/') ? p.slice('/models/'.length) : '';
    if (model && !model.includes('/') && !model.includes(VERB_SEPARATOR)) {
      return { operation: 'models.get', surface: 'gemini.models', model };
    }
    const fileId = idAfter(p, '/files/');
    if (fileId) {
      return { operation: 'files.get', surface: 'gemini.files', fileId };
    }
    return null;
  }

  return null;
}

function stripQuery(path: string): string {
  return path.split('?')[0] ?? '';
}

/**
 * The file id after a prefix, restored to its canonical `files/…` form.
 *
 * Returns `''` for a nested path, so a future `/files/{id}:download` is not
 * mistaken for a lookup.
 */
function idAfter(path: string, prefix: string): string {
  if (!path.startsWith(prefix)) return '';
  const id = path.slice(prefix.length);
  if (id === '' || id.includes('/') || id.includes(VERB_SEPARATOR)) return '';
  return `files/${id}`;
}

/**
 * The outbound request line for an operation.
 *
 * Returns `query` as well as the path, because a streaming request needs
 * `?alt=sse`: without it Gemini answers `:streamGenerateContent` with a single
 * JSON array instead of an SSE stream, which is a completely different thing to
 * parse. Asking for SSE is what makes the response incrementally readable.
 */
export function routeFor(match: RouteMatch): {
  method: HttpMethod;
  path: string;
  query?: Record<string, string>;
} {
  const base = `/${API_VERSION}`;

  switch (match.operation) {
    case 'responses.create': {
      // No `?alt=sse` and no second verb on this surface: Interactions streams
      // from the same path, switched by `stream: true` in the body.
      if (match.surface === 'gemini.interactions') {
        return { method: 'POST', path: `${base}${INTERACTIONS_PATH}` };
      }

      const model = stripModelPrefix(match.model);
      const verb = match.stream ? 'streamGenerateContent' : 'generateContent';
      const route = {
        method: 'POST' as const,
        path: `${base}/models/${model}${VERB_SEPARATOR}${verb}`,
      };
      return match.stream ? { ...route, query: { alt: 'sse' } } : route;
    }
    case 'responses.get':
      return {
        method: 'GET',
        path: `${base}${INTERACTIONS_PATH}/${match.responseId}`,
      };
    case 'responses.delete':
      return {
        method: 'DELETE',
        path: `${base}${INTERACTIONS_PATH}/${match.responseId}`,
      };
    case 'responses.cancel':
      return {
        method: 'POST',
        path: `${base}${INTERACTIONS_PATH}/${match.responseId}${CANCEL_SEGMENT}`,
      };
    case 'models.list':
      return { method: 'GET', path: `${base}/models` };
    case 'models.get':
      return {
        method: 'GET',
        path: `${base}/models/${stripModelPrefix(match.model)}`,
      };

    case 'files.create':
      // The transport turns this into the two-step resumable exchange Gemini
      // requires; the dialect only names the endpoint.
      return { method: 'POST', path: UPLOAD_PATH };
    case 'files.list':
      return { method: 'GET', path: `${base}/files` };
    case 'files.get':
      return {
        method: 'GET',
        path: `${base}/files/${stripFilePrefix(match.fileId)}`,
      };
    case 'files.delete':
      return {
        method: 'DELETE',
        path: `${base}/files/${stripFilePrefix(match.fileId)}`,
      };
  }
}
