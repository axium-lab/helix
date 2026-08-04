/**
 * One error class for every provider.
 *
 * The point is that a consumer writes one `catch` and gets the same shape whether
 * the failure came from OpenAI's SDK, a Gemini HTTP 400, a DNS resolution
 * failure or an aborted socket. v0.1 passed provider errors through raw, which
 * meant every caller had to know four error shapes.
 *
 * The second purpose is being **forwardable**: `httpStatus` is always a number,
 * so a proxy can put it on a response without inventing one.
 */

/**
 * Failure kinds, deliberately coarse.
 *
 * These are the distinctions a caller actually branches on — retry, re-auth,
 * fix the request, give up. Finer detail stays in `meta` rather than
 * multiplying categories.
 *
 * `quota_exceeded` is separate from `rate_limit` because they need opposite
 * responses: a rate limit is worth retrying after a wait, an exhausted quota is
 * not.
 */
export type HelixErrorCategory =
  | 'auth_error'
  | 'permission_denied'
  | 'not_found'
  | 'rate_limit'
  | 'quota_exceeded'
  | 'content_filter'
  | 'invalid_request'
  | 'server_error'
  | 'timeout'
  | 'connection_error'
  | 'unknown';

/**
 * Status to report when the provider gave us no HTTP response at all — a DNS
 * failure, a dropped connection, a timeout — or when it returned one without a
 * usable status.
 *
 * A real status from a real response always wins over these; they exist so that
 * `httpStatus` can be non-optional, which is what makes the error forwardable
 * without a `?? 500` at every call site.
 *
 * `connection_error` is 502 and `timeout` is 504 because from the client's
 * perspective Helix *is* the gateway: it failed to reach upstream, or upstream
 * took too long.
 */
const DEFAULT_STATUS: Record<HelixErrorCategory, number> = {
  auth_error: 401,
  permission_denied: 403,
  not_found: 404,
  rate_limit: 429,
  quota_exceeded: 429,
  content_filter: 400,
  invalid_request: 400,
  server_error: 500,
  timeout: 504,
  connection_error: 502,
  unknown: 500,
};

/**
 * Registered on the global symbol registry rather than as a local symbol, so
 * identity survives across module realms.
 *
 * Why it matters here: Axium may end up with two copies of this package (a
 * duplicated dependency, a bundled build alongside a linked one), and then
 * `instanceof` returns false for an error that genuinely is a `HelixError`.
 * A global-registry symbol is the same symbol in both copies.
 */
const HELIX_ERROR_BRAND = Symbol.for('helix.error');

export interface HelixErrorInit {
  category: HelixErrorCategory;
  message: string;
  /** Dialect or transport name. A free string, so an external one can say so. */
  provider: string;
  /** Omit when there was no HTTP response; the category's default is used. */
  httpStatus?: number;
  requestId?: string;
  /** The raw provider error body, for anything not normalised above. */
  meta?: Record<string, unknown>;
  cause?: unknown;
}

export class HelixError extends Error {
  override readonly name = 'HelixError';

  readonly category: HelixErrorCategory;
  readonly provider: string;
  /** Always a number. See `DEFAULT_STATUS`. */
  readonly httpStatus: number;
  readonly requestId?: string;
  readonly meta?: Record<string, unknown>;

  /** @internal Cross-realm marker read by `isHelixError`. */
  readonly [HELIX_ERROR_BRAND] = true as const;

  constructor(init: HelixErrorInit) {
    // `cause` goes through the standard Error option (ES2022) rather than a
    // field of our own, so it interoperates with anything that already
    // understands error chains.
    super(init.message, init.cause !== undefined ? { cause: init.cause } : {});

    this.category = init.category;
    this.provider = init.provider;
    this.httpStatus = init.httpStatus ?? DEFAULT_STATUS[init.category];
    if (init.requestId !== undefined) this.requestId = init.requestId;
    if (init.meta !== undefined) this.meta = init.meta;
  }

  /** Whether retrying the same request could plausibly succeed. */
  get retryable(): boolean {
    return (
      this.category === 'rate_limit' ||
      this.category === 'timeout' ||
      this.category === 'connection_error' ||
      this.category === 'server_error'
    );
  }
}

/**
 * Narrows an unknown caught value to `HelixError`.
 *
 * Checks the brand instead of using `instanceof`, for the duplicated-copy reason
 * described above.
 */
export function isHelixError(err: unknown): err is HelixError {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as Record<PropertyKey, unknown>)[HELIX_ERROR_BRAND] === true
  );
}

/** The status a category falls back to. Exposed for dialects writing errors out. */
export function defaultStatusFor(category: HelixErrorCategory): number {
  return DEFAULT_STATUS[category];
}
