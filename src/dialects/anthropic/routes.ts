/**
 * Path ↔ operation, both directions.
 *
 * Anthropic serves one generation surface of its own, `POST /v1/messages`. The
 * second one recognised here is the same operation as Claude on Vertex AI
 * addresses it — `POST /v1/models/{model}:rawPredict`, or `:streamRawPredict`
 * when streaming — where the model and the streaming flag live in the path
 * rather than the body. The match reports both, so a reply can be written in the
 * shape the caller used.
 */

import type { HttpMethod, WireSurface } from '../../core/index.js';

export type RouteMatch =
  | {
      operation: 'responses.create';
      surface: Extract<WireSurface, 'anthropic.messages'>;
    }
  | {
      operation: 'responses.create';
      surface: Extract<WireSurface, 'anthropic.vertex'>;
      model: string;
      /** From the verb: `:streamRawPredict` streams, `:rawPredict` does not. */
      stream: boolean;
    }
  | { operation: 'models.list'; surface: 'anthropic.models' }
  | { operation: 'models.get'; surface: 'anthropic.models'; model: string }
  | { operation: 'files.create'; surface: 'anthropic.files' }
  | { operation: 'files.list'; surface: 'anthropic.files' }
  | { operation: 'files.get'; surface: 'anthropic.files'; fileId: string }
  | { operation: 'files.delete'; surface: 'anthropic.files'; fileId: string };

const API_VERSION = 'v1';

/** Google's custom-method verbs for the Vertex surface, as in `{model}:verb`. */
const VERTEX_VERBS: Record<string, boolean> = {
  rawPredict: false,
  streamRawPredict: true,
};

/**
 * Strips the query string, any trailing slash, and an optional leading `/v1` —
 * accepted on the way in because a client's raw request carries it and a proxy
 * that already routed on a prefix may not.
 */
function normalize(path: string): string {
  const withoutQuery = path.split('?')[0] ?? '';
  const trimmed =
    withoutQuery.length > 1 && withoutQuery.endsWith('/')
      ? withoutQuery.slice(0, -1)
      : withoutQuery;

  return trimmed.startsWith(`/${API_VERSION}/`)
    ? trimmed.slice(API_VERSION.length + 1)
    : trimmed;
}

/**
 * Recognises a request, or returns `null` if this dialect does not serve it.
 *
 * `null` rather than a throw so a router probing which dialect owns a path gets
 * a boolean. `/v1/messages/count_tokens`, `/v1/messages/batches` and
 * `/v1/files/{id}/content` are deliberately not matched: none has an IR
 * operation, and claiming one would promise a translation that does not exist.
 */
export function matchRoute(method: HttpMethod, path: string): RouteMatch | null {
  const p = normalize(path);

  if (method === 'POST') {
    if (p === '/messages') {
      return { operation: 'responses.create', surface: 'anthropic.messages' };
    }
    if (p === '/files') {
      return { operation: 'files.create', surface: 'anthropic.files' };
    }
    const vertex = matchVertex(p);
    if (vertex) return vertex;
    return null;
  }

  if (method === 'GET') {
    if (p === '/models') {
      return { operation: 'models.list', surface: 'anthropic.models' };
    }
    if (p === '/files') {
      return { operation: 'files.list', surface: 'anthropic.files' };
    }
    const model = idAfter(p, '/models/');
    if (model) {
      return { operation: 'models.get', surface: 'anthropic.models', model };
    }
    const fileId = idAfter(p, '/files/');
    if (fileId) {
      return { operation: 'files.get', surface: 'anthropic.files', fileId };
    }
    return null;
  }

  if (method === 'DELETE') {
    const fileId = idAfter(p, '/files/');
    if (fileId) {
      return { operation: 'files.delete', surface: 'anthropic.files', fileId };
    }
    return null;
  }

  return null;
}

/**
 * `/models/{model}:rawPredict` or `/models/{model}:streamRawPredict`.
 *
 * The model is split at the **last** colon, because a model id may carry a
 * snapshot suffix (`claude-haiku-4-5@20251001`) but never a colon of its own —
 * on Google's API style the colon is reserved for the verb.
 */
function matchVertex(path: string): RouteMatch | null {
  const prefix = '/models/';
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length);
  const at = rest.lastIndexOf(':');
  if (at <= 0) return null;

  const model = decodeURIComponent(rest.slice(0, at));
  const stream = VERTEX_VERBS[rest.slice(at + 1)];
  if (stream === undefined || model.includes('/')) return null;

  return { operation: 'responses.create', surface: 'anthropic.vertex', model, stream };
}

/** The id after a prefix, or `''`. Rejects nested paths such as `/files/{id}/content`. */
function idAfter(path: string, prefix: string): string {
  if (!path.startsWith(prefix)) return '';
  const id = path.slice(prefix.length);
  return id !== '' && !id.includes('/') ? id : '';
}

/* ────────────────────────────── outbound ────────────────────────────── */

export type RouteSpec =
  | { operation: 'responses.create'; surface: 'anthropic.messages' }
  | { operation: 'responses.create'; surface: 'anthropic.vertex'; model: string; stream: boolean }
  | { operation: 'models.list'; surface: 'anthropic.models' }
  | { operation: 'models.get'; surface: 'anthropic.models'; model: string }
  | { operation: 'files.create'; surface: 'anthropic.files' }
  | { operation: 'files.list'; surface: 'anthropic.files' }
  | { operation: 'files.get'; surface: 'anthropic.files'; fileId: string }
  | { operation: 'files.delete'; surface: 'anthropic.files'; fileId: string };

/** Builds the method and path for an operation. The inverse of `matchRoute`. */
export function routeFor(spec: RouteSpec): { method: HttpMethod; path: string } {
  const v = `/${API_VERSION}`;
  switch (spec.operation) {
    case 'responses.create':
      if (spec.surface === 'anthropic.vertex') {
        const verb = spec.stream ? 'streamRawPredict' : 'rawPredict';
        return { method: 'POST', path: `${v}/models/${encodeURIComponent(spec.model)}:${verb}` };
      }
      return { method: 'POST', path: `${v}/messages` };
    case 'models.list':
      return { method: 'GET', path: `${v}/models` };
    case 'models.get':
      return { method: 'GET', path: `${v}/models/${encodeURIComponent(spec.model)}` };
    case 'files.create':
      return { method: 'POST', path: `${v}/files` };
    case 'files.list':
      return { method: 'GET', path: `${v}/files` };
    case 'files.get':
      return { method: 'GET', path: `${v}/files/${encodeURIComponent(spec.fileId)}` };
    case 'files.delete':
      return { method: 'DELETE', path: `${v}/files/${encodeURIComponent(spec.fileId)}` };
  }
}
