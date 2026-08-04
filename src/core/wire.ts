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
   * Typed as `unknown` because it is not always JSON: file uploads carry
   * multipart or raw bytes. Dialects narrow it; transports serialise it.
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
