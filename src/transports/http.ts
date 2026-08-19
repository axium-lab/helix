/**
 * The only place in the package that touches the network.
 *
 * Everything above this file is a pure function of its inputs. That is what makes
 * the 229 tests written so far run in milliseconds with no credentials — and it is
 * worth keeping true, so nothing here leaks upward.
 */

import { HelixError, isMultipartBody } from '../core/index.js';
import type {
  MultipartBody,
  WireRequest,
  WireResponse,
} from '../core/index.js';

/**
 * Ten minutes.
 *
 * Generous on purpose: a reasoning model with a large budget genuinely can take
 * minutes, and a timeout that fires mid-generation destroys work that was already
 * paid for. This bounds the wait for *response headers*, not for the body — see
 * `performRequest`.
 */
export const DEFAULT_TIMEOUT_MS = 600_000;

/** Matches a path segment that is an API version: `v1`, `v1beta`, `v2alpha`. */
const VERSION_SEGMENT = /^v\d+[a-z]*\d*$/;

/**
 * Joins a base URL with a dialect-built path.
 *
 * The problem this solves: dialects emit paths **with** the version prefix
 * (`/v1/chat/completions`), because that keeps `matchRoute` and `routeFor`
 * symmetric. But the ecosystem convention is for a base URL to *end* in the
 * version — it is what OpenAI's own SDK does, what Groq and OpenRouter document,
 * and what our own llm-mock publishes (`https://api.llm-mock.dev/openai/v1`).
 * Joining naively would give `/v1/v1/chat/completions`.
 *
 * So a duplicated version segment is dropped. **Only** version-shaped segments,
 * which is what makes this safe rather than clever: a base URL ending in
 * `/models` will never swallow a path starting with `/models/`.
 *
 *   https://api.openai.com             + /v1/chat/completions  → …/v1/chat/completions
 *   https://api.openai.com/v1          + /v1/chat/completions  → …/v1/chat/completions
 *   https://api.llm-mock.dev/openai/v1 + /v1/chat/completions  → …/openai/v1/chat/completions
 *
 * The duplicate is dropped from the **base**, not from the path, and that is what
 * makes Gemini's Files API work. It writes `/upload/v1beta/files`, with `/upload`
 * *before* the version, so removing the path's leading segment would give
 * `…/v1beta/upload/v1beta/files` — a 404 from Google. The version belongs to the
 * path; the base gives up its own when the two agree.
 *
 *   https://…googleapis.com/v1beta     + /upload/v1beta/files  → …/upload/v1beta/files
 */
export function resolveUrl(
  baseUrl: string,
  path: string,
  query?: Record<string, string>,
): string {
  let base = baseUrl.replace(/\/+$/, '');
  const baseLastSegment = base.split('/').pop() ?? '';

  const suffix = path.startsWith('/') ? path : `/${path}`;

  // Only the first two segments of the path are examined: far enough to find the
  // version behind an `/upload`, and near enough that a `files/v1beta` id further
  // down cannot be mistaken for one.
  if (
    VERSION_SEGMENT.test(baseLastSegment) &&
    suffix.split('/', 3).includes(baseLastSegment)
  ) {
    base = base.slice(0, -(baseLastSegment.length + 1));
  }

  const url = new URL(base + suffix);
  for (const [key, value] of Object.entries(query ?? {})) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

export interface PerformOptions {
  timeoutMs?: number;
  /** Provider name for any `HelixError` raised here. */
  provider: string;
  /** Injected in tests; defaults to the global. */
  fetchImpl?: typeof fetch;
}

/**
 * Serialises a `WireRequest` body.
 *
 * Strings and bytes pass through untouched — that is how a caller sends something
 * that is not JSON. Everything else is JSON, which covers every current case.
 *
 * Typed concretely rather than as `BodyInit`, which is a DOM global and not in
 * scope here: `lib` is `["ES2022"]` on purpose, since pulling in DOM to name one
 * type would also bring `window` and `document` into a Node-only package.
 */
type SerialisedBody = string | Uint8Array | FormData | undefined;

function serialiseBody(body: unknown): SerialisedBody {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return body;
  if (isMultipartBody(body)) return toFormData(body);
  return JSON.stringify(body);
}

/**
 * Turns the dialect's plain description of a multipart body into a real one.
 *
 * This is the last possible moment, and on purpose: everything upstream stays
 * inspectable data.
 */
function toFormData(body: MultipartBody): FormData {
  const form = new FormData();

  for (const part of body.parts) {
    if (typeof part.value === 'string' && part.filename === undefined) {
      form.append(part.name, part.value);
      continue;
    }
    // A filename makes it an attachment even when the value is text.
    const blob = new Blob([part.value], {
      type: part.contentType ?? 'application/octet-stream',
    });
    form.append(part.name, blob, part.filename ?? part.name);
  }

  return form;
}

/**
 * Builds the fetch init, omitting `body` entirely when there is none.
 *
 * `exactOptionalPropertyTypes` rejects `{ body: undefined }` even though it looks
 * equivalent to omitting the key — and it is right to: a `GET` with an explicit
 * undefined body is not the same request as a `GET` with no body, and some
 * runtimes treat them differently.
 */
function buildInit(req: WireRequest, signal: AbortSignal) {
  const body = serialiseBody(req.body);
  const headers = { ...req.headers };

  if (body instanceof FormData) {
    // **Must be removed, not overwritten.** A multipart content type is
    // meaningless without its boundary, which is generated here by `fetch` when it
    // sets the header itself. Leaving the dialect's `application/json` — or even a
    // hand-written `multipart/form-data` — makes the server unable to find the part
    // separator, and the upload fails with a parse error that names the wrong
    // cause.
    delete headers['content-type'];
  }

  return {
    method: req.method,
    headers,
    signal,
    ...(body !== undefined && { body }),
  };
}

function collectHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  // Already lowercased by the platform, which matches the WireRequest contract.
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}

/**
 * Turns a thrown fetch failure into a `HelixError`.
 *
 * These are the cases where there is no response at all, so there is no
 * `WireResponse` to return and no provider error body to read. `httpStatus`
 * defaults to 502/504 via the category, which is what makes the result
 * forwardable: from the client's point of view Helix *is* the gateway.
 */
function asTransportError(
  err: unknown,
  provider: string,
  timedOut: boolean,
): HelixError {
  if (timedOut) {
    return new HelixError({
      category: 'timeout',
      message: 'The request to the provider timed out.',
      provider,
      cause: err,
    });
  }
  return new HelixError({
    category: 'connection_error',
    message: err instanceof Error ? err.message : 'Failed to reach the provider.',
    provider,
    cause: err,
  });
}

/**
 * Performs a request and reads the whole body.
 *
 * **Does not throw on an HTTP error status.** A 429 comes back as a `WireResponse`
 * with `status: 429`, because only the dialect can read the provider's error body
 * — and we have already seen how much is hidden in there (Google reporting a bad
 * API key as a 400 `INVALID_ARGUMENT`). It throws only when there is nothing to
 * return.
 *
 * No retries, deliberately. `HelixError.retryable` exists so the *caller* decides:
 * a retry inside here would hide latency and double a bill without anyone above
 * knowing it happened. Axium can implement whatever policy it wants.
 */
export async function performRequest(
  url: string,
  req: WireRequest,
  opts: PerformOptions,
): Promise<WireResponse> {
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  try {
    const response = await doFetch(url, buildInit(req, controller.signal));

    const text = await response.text();
    return {
      status: response.status,
      headers: collectHeaders(response),
      body: parseMaybeJson(text),
    };
  } catch (err) {
    throw asTransportError(err, opts.provider, timedOut);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Performs a request and yields the body in chunks.
 *
 * The timeout is cleared as soon as headers arrive, so it bounds *time to first
 * response* and not the length of the stream. Bounding the whole stream would kill
 * a long generation partway through, which is the opposite of what a timeout is
 * for.
 *
 * Throws before yielding anything if the response opens with an error status:
 * there is no stream to hand over, and the body is an error document that the
 * dialect needs whole.
 */
export async function* performStreamRequest(
  url: string,
  req: WireRequest,
  opts: PerformOptions,
): AsyncIterable<Uint8Array> {
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  let response: Response;
  try {
    response = await doFetch(url, buildInit(req, controller.signal));
  } catch (err) {
    clearTimeout(timer);
    throw asTransportError(err, opts.provider, timedOut);
  }

  // Headers are in: the stream itself is not on a clock.
  clearTimeout(timer);

  if (response.status >= 400) {
    const text = await response.text();
    throw new HelixError({
      category: response.status >= 500 ? 'server_error' : 'invalid_request',
      message: `The provider rejected the streaming request with status ${response.status}.`,
      provider: opts.provider,
      httpStatus: response.status,
      meta: { body: parseMaybeJson(text) as unknown },
    });
  }

  if (!response.body) {
    throw new HelixError({
      category: 'server_error',
      message: 'The provider returned no response body for a streaming request.',
      provider: opts.provider,
      httpStatus: response.status,
    });
  }

  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
  } catch (err) {
    throw asTransportError(err, opts.provider, false);
  } finally {
    reader.releaseLock();
  }
}

/**
 * Providers are not always honest about content types — an HTML error page from a
 * gateway, a plain-text 503 — so the body is parsed opportunistically and handed
 * over as a string when it is not JSON. The dialect decides what to make of it.
 */
function parseMaybeJson(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
