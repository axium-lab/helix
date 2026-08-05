/**
 * The HTTP layer, as data.
 *
 * This is the contract between dialects and transports, and it is the reason
 * both can stay ignorant of each other: a dialect produces a `WireRequest`
 * without knowing where it will be sent, and a transport sends it without
 * knowing what is inside.
 *
 * It lives in `core/` rather than in `dialects/` on purpose. If it lived there,
 * transports would have to import from the dialect module, coupling the two
 * things the whole design exists to keep apart.
 */

/**
 * PUT is included for resumable uploads (Gemini's file protocol, GCS signed
 * URLs). Nothing uses it yet, but widening a public union later is a breaking
 * change and this costs nothing now.
 */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

/**
 * One field of a multipart upload.
 *
 * `filename` is what turns a field into a file part: providers use its presence to
 * decide whether the value is a form value or an attachment.
 */
export interface MultipartPart {
  name: string;
  value: string | Uint8Array;
  filename?: string;
  contentType?: string;
}

/**
 * A multipart body, as data.
 *
 * Deliberately **not** a `FormData`. A dialect must produce values that can be
 * inspected and compared — every round-trip test in this package asserts on
 * `wire.body` — and a `FormData` is opaque to `toEqual`, cannot be diffed, and
 * would drag a browser-shaped object into the pure layer. The transport turns this
 * into a real `FormData` at the last moment, which is also the only place that
 * knows how to serialise anything.
 *
 * `kind` discriminates it from an ordinary JSON body, since `WireRequest.body` is
 * `unknown`. Checked together with `parts` being an array, so a JSON payload that
 * happens to carry a `kind` field cannot be mistaken for one.
 */
export interface MultipartBody {
  kind: 'multipart';
  parts: MultipartPart[];
}

export function isMultipartBody(body: unknown): body is MultipartBody {
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as MultipartBody).kind === 'multipart' &&
    Array.isArray((body as MultipartBody).parts)
  );
}

/**
 * A request expressed as data, before it has an address.
 *
 * `path` is dialect-relative, never absolute: the dialect writes
 * `/v1/chat/completions` and the transport prefixes its own base URL. This is
 * what allows one dialect to reach OpenAI, Azure or a mock endpoint unchanged.
 */
export interface WireRequest {
  method: HttpMethod;
  path: string;
  query?: Record<string, string>;
  /**
   * Header names MUST be lowercase. HTTP treats them case-insensitively, so a
   * plain object can otherwise hold both `Content-Type` and `content-type` and
   * a lookup for `anthropic-version` silently misses `Anthropic-Version`.
   * Normalise anything coming from outside with `normalizeHeaders`.
   */
  headers?: Record<string, string>;
  /**
   * Typed as `unknown` because it is not always JSON: a file upload carries a
   * `MultipartBody`, and some endpoints take raw bytes. Dialects narrow it;
   * transports serialise it.
   */
  body?: unknown;
}

/** A response expressed as data, after the transport has read it. */
export interface WireResponse {
  status: number;
  /** Lowercase keys, same contract as `WireRequest.headers`. */
  headers?: Record<string, string>;
  body: unknown;
}

/**
 * Lowercases every header name so lookups are reliable.
 *
 * The one piece of behaviour in `core/`, and it is here because it enforces the
 * contract declared just above rather than implementing any provider's rules.
 *
 * On duplicate names after lowercasing, the last value wins — the same thing
 * `fetch` does when handed a plain object.
 */
export function normalizeHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;

  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name.toLowerCase()] = value;
  }
  return out;
}
