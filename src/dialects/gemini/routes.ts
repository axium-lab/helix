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
  | { operation: 'models.list'; surface: 'gemini.models' }
  | { operation: 'models.get'; surface: 'gemini.models'; model: string };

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
 * Removes the `models/` prefix from a model id.
 *
 * Gemini is inconsistent with itself: `models.list` returns
 * `name: "models/gemini-3.6-flash"`, but the generation URI takes the bare id
 * after `/models/`. The IR stores the bare form so `model` is interchangeable
 * with OpenAI's `gpt-4o-mini`, and this dialect re-adds the prefix where the wire
 * wants it.
 */
export function stripModelPrefix(model: string): string {
  return model.startsWith('models/') ? model.slice('models/'.length) : model;
}

export function matchRoute(method: HttpMethod, path: string): RouteMatch | null {
  const p = normalize(path);

  if (method === 'POST') {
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
    const model = p.startsWith('/models/') ? p.slice('/models/'.length) : '';
    if (model && !model.includes('/') && !model.includes(VERB_SEPARATOR)) {
      return { operation: 'models.get', surface: 'gemini.models', model };
    }
    return null;
  }

  return null;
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
      const model = stripModelPrefix(match.model);
      const verb = match.stream ? 'streamGenerateContent' : 'generateContent';
      const route = {
        method: 'POST' as const,
        path: `${base}/models/${model}${VERB_SEPARATOR}${verb}`,
      };
      return match.stream ? { ...route, query: { alt: 'sse' } } : route;
    }
    case 'models.list':
      return { method: 'GET', path: `${base}/models` };
    case 'models.get':
      return {
        method: 'GET',
        path: `${base}/models/${stripModelPrefix(match.model)}`,
      };
  }
}
