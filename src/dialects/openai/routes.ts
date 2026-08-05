/**
 * Path ↔ operation, both directions.
 *
 * The path is the only place on the wire that says what is being asked for — the
 * bodies of `POST /v1/chat/completions` and `POST /v1/embeddings` are both just
 * JSON. So recognising it is half of `decodeRequest`, and producing it is half of
 * `encodeRequest`.
 *
 * Both directions live here for the same reason `request.ts` holds decode and
 * encode together: they are one mapping, and splitting them is how they drift.
 */

import type { HttpMethod, WireSurface } from '../../core/index.js';

/**
 * OpenAI serves two surfaces for the same operation, and they are not
 * interchangeable: a client that asked on one must be answered on the same one.
 * Which is why the match reports it.
 */
export type RouteMatch =
  | {
      operation: 'responses.create';
      surface: Extract<WireSurface, 'openai.chat' | 'openai.responses'>;
    }
  | { operation: 'models.list'; surface: 'openai.models' }
  | { operation: 'models.get'; surface: 'openai.models'; model: string }
  | { operation: 'files.create'; surface: 'openai.files' }
  | { operation: 'files.list'; surface: 'openai.files' }
  | { operation: 'files.get'; surface: 'openai.files'; fileId: string }
  | { operation: 'files.delete'; surface: 'openai.files'; fileId: string };

const API_VERSION = 'v1';

/**
 * Strips the query string, any trailing slash, and an optional leading `/v1`.
 *
 * The version is optional on the way in because the caller decides how much of
 * the URL it hands over: a client's raw request reads `/v1/chat/completions`
 * (OpenAI SDKs put the version in their base URL, so it lands in the path), but a
 * proxy that already routed on a prefix may pass `/chat/completions`. Accepting
 * both costs one line and removes a whole class of integration confusion.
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
 * Returning `null` rather than throwing keeps the decision with the caller:
 * `decodeRequest` turns it into a `not_found` `HelixError`, but a router probing
 * which dialect owns a path wants a boolean, not an exception.
 */
export function matchRoute(method: HttpMethod, path: string): RouteMatch | null {
  const p = normalize(path);

  if (method === 'POST') {
    if (p === '/chat/completions') {
      return { operation: 'responses.create', surface: 'openai.chat' };
    }
    if (p === '/responses') {
      return { operation: 'responses.create', surface: 'openai.responses' };
    }
    if (p === '/files') {
      return { operation: 'files.create', surface: 'openai.files' };
    }
    return null;
  }

  if (method === 'GET') {
    if (p === '/models') {
      return { operation: 'models.list', surface: 'openai.models' };
    }
    if (p === '/files') {
      return { operation: 'files.list', surface: 'openai.files' };
    }
    // Ids contain no slashes on OpenAI (unlike Gemini's `models/x` and `files/x`),
    // so a single trailing segment is the whole id.
    const model = p.startsWith('/models/') ? p.slice('/models/'.length) : '';
    if (model && !model.includes('/')) {
      return { operation: 'models.get', surface: 'openai.models', model };
    }
    const fileId = idAfter(p, '/files/');
    if (fileId) {
      return { operation: 'files.get', surface: 'openai.files', fileId };
    }
    return null;
  }

  if (method === 'DELETE') {
    const fileId = idAfter(p, '/files/');
    if (fileId) {
      return { operation: 'files.delete', surface: 'openai.files', fileId };
    }
    return null;
  }

  return null;
}

/**
 * The id after a prefix, or `''` when the path does not match.
 *
 * Rejects nested paths, so `/files/{id}/content` — the download endpoint, which is
 * a different operation we do not model — is not mistaken for a file lookup.
 */
function idAfter(path: string, prefix: string): string {
  if (!path.startsWith(prefix)) return '';
  const id = path.slice(prefix.length);
  return id !== '' && !id.includes('/') ? id : '';
}

/**
 * The outbound path for an operation.
 *
 * Always emitted **with** the version prefix, so it is the same string
 * `matchRoute` accepts and a round-trip is byte-identical. That makes the base
 * URL an origin (`https://api.openai.com`), not an origin plus version — a
 * mismatch with the ecosystem convention where `baseURL` usually ends in `/v1`.
 * Reconciling the two is the transport's job, in a later phase; a dialect has no
 * business knowing about base URLs.
 *
 * `surface` chooses between the two POST routes. Defaults to `openai.chat`
 * because that is what virtually every client speaks today.
 */
export function routeFor(
  match: RouteMatch,
): { method: HttpMethod; path: string } {
  const base = `/${API_VERSION}`;

  switch (match.operation) {
    case 'responses.create':
      return {
        method: 'POST',
        path:
          match.surface === 'openai.responses'
            ? `${base}/responses`
            : `${base}/chat/completions`,
      };
    case 'models.list':
      return { method: 'GET', path: `${base}/models` };
    case 'models.get':
      return { method: 'GET', path: `${base}/models/${match.model}` };
    case 'files.create':
      return { method: 'POST', path: `${base}/files` };
    case 'files.list':
      return { method: 'GET', path: `${base}/files` };
    case 'files.get':
      return { method: 'GET', path: `${base}/files/${match.fileId}` };
    case 'files.delete':
      return { method: 'DELETE', path: `${base}/files/${match.fileId}` };
  }
}
