/**
 * The bearer-token core every OAuth vendor shares.
 *
 * `google/auth.ts` was written first and `azure/auth.ts` second, and the second
 * copy is what proved the split: a token cache with an expiry margin, one mint
 * in flight at a time, a static token that bypasses everything, a callback that
 * delegates — none of it is Google's or Microsoft's. What *is* theirs is how a
 * token gets minted, so that is the one abstract method.
 *
 * The response readers live here too, because both vendors answer a token
 * request with `{access_token, expires_in}` and refuse one with
 * `{error, error_description}`. The differences are in the details — Azure's
 * managed identity endpoints send `expires_in` as a **string**, and one of them
 * sends only `expires_on` — and reading them in one place means both vendors
 * get the lenient parse.
 *
 * Still zero dependencies and zero imports beyond `HelixError`: `fetch`,
 * `Response` and `URLSearchParams` are platform globals.
 */

import { HelixError } from '../core/index.js';

export type TokenResult = string | { token: string; expiresAt: number };

/** The vendor-neutral part of a credential config. See `BearerAuth.token`. */
export interface BearerAuthConfig {
  /**
   * A token someone else already minted.
   *
   * Not merely an escape hatch: it is what makes a bearer transport testable
   * against a real HTTP server. llm-mock accepts a fixed bearer key and cannot
   * mint anything, so without this the mock tier would have no OAuth coverage.
   */
  accessToken?: string;
  /**
   * Delegation.
   *
   * Anyone already running the vendor's own identity library plugs it in here
   * in one line, and Helix keeps its zero-dependency promise. Return
   * `{ token, expiresAt }` to have the result cached; return a bare string to
   * own the caching yourself, in which case this is called on every request.
   */
  getAccessToken?: () => TokenResult | Promise<TokenResult>;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
}

export interface MintedToken {
  token: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/** What `BearerAuth.tokenWithExpiry` returns. */
export interface AccessToken {
  token: string;
  /**
   * Epoch milliseconds: the real expiry, with no refresh margin taken off.
   * Absent when unknown — a static `accessToken`, or a `getAccessToken` that
   * returns a bare string.
   */
  expiresAt?: number;
}

/**
 * Refresh this long before the token actually expires.
 *
 * Covers clock skew between us and the vendor, plus the flight time of the
 * request the token is about to be used on.
 */
const EXPIRY_MARGIN_MS = 60_000;

export abstract class BearerAuth {
  private readonly base: BearerAuthConfig;
  private cached?: MintedToken;
  /**
   * The mint in progress, if any.
   *
   * Without it, ten concurrent requests arriving on a cold cache each start their
   * own token exchange — ten round trips where one would do, and both vendors
   * rate limit their token endpoints. Sharing the promise makes the extra nine
   * wait for the first.
   */
  private inFlight: Promise<AccessToken> | undefined;

  protected constructor(config: BearerAuthConfig) {
    this.base = config;
  }

  /**
   * A usable access token, minted or cached.
   *
   * In precedence order:
   *
   * 1. `accessToken` — used as given, never cached or refreshed, because we have
   *    no idea when it expires and the caller clearly owns its lifecycle.
   * 2. `getAccessToken()` — cached only if it says when it expires.
   * 3. Whatever the vendor's `mint()` does with the rest of its config.
   */
  async token(): Promise<string> {
    return (await this.tokenWithExpiry()).token;
  }

  /** `token()`, same precedence and same cache, along with when it expires. */
  async tokenWithExpiry(): Promise<AccessToken> {
    const { accessToken } = this.base;
    if (accessToken !== undefined && accessToken !== '') return { token: accessToken };

    const cached = this.cached;
    if (cached && Date.now() < cached.expiresAt - EXPIRY_MARGIN_MS) {
      return { ...cached };
    }

    // Join the mint already running rather than starting a second one.
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.resolve().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async resolve(): Promise<AccessToken> {
    const { getAccessToken } = this.base;

    if (getAccessToken) {
      const result = await getAccessToken();
      if (typeof result === 'string') return { token: result };
      this.cached = { token: result.token, expiresAt: result.expiresAt };
      return { ...this.cached };
    }

    const minted = await this.mint();
    this.cached = minted;
    return { ...minted };
  }

  /** The vendor's part: turn its configured credential into a token. */
  protected abstract mint(): Promise<MintedToken>;

  protected fetch(url: string, init: RequestInit): Promise<Response> {
    const impl = this.base.fetchImpl ?? globalThis.fetch;
    return impl(url, init);
  }
}

/* ───────────────────────────── shared reading ───────────────────────────── */

export interface TokenResponseContext {
  /** Goes on the `HelixError`. */
  provider: string;
  /** Who answered, for the message: `Google`, `Microsoft`. */
  vendor: string;
  /** What was asked, for the message: `the token exchange`, `the metadata server`. */
  source: string;
  /**
   * Seconds to assume when the response names no expiry. Treating absence as
   * "already expired" would spin, so each caller names the lifetime its grant
   * is known to have.
   */
  fallbackLifetimeS: number;
}

/**
 * `{access_token, expires_in | expires_on}` → a cached token.
 *
 * `expires_in` is relative seconds and `expires_on` is an epoch in seconds; both
 * arrive as a number from Google and as a **string** from Azure's managed
 * identity endpoints, and App Service sends only the second. Reading all four
 * forms here is what lets one reader serve both vendors.
 */
export async function readTokenResponse(
  res: Response,
  ctx: TokenResponseContext,
): Promise<MintedToken> {
  const payload = (await res.json().catch(() => null)) as {
    access_token?: unknown;
    expires_in?: unknown;
    expires_on?: unknown;
  } | null;

  const token = payload?.access_token;
  if (typeof token !== 'string' || token === '') {
    throw new HelixError({
      category: 'auth_error',
      message: `${ctx.vendor} accepted ${ctx.source} but returned no access_token.`,
      provider: ctx.provider,
      httpStatus: res.status,
    });
  }

  const expiresIn = asSeconds(payload?.expires_in);
  if (expiresIn !== undefined) {
    return { token, expiresAt: Date.now() + expiresIn * 1000 };
  }
  const expiresOn = asSeconds(payload?.expires_on);
  if (expiresOn !== undefined) {
    return { token, expiresAt: expiresOn * 1000 };
  }
  return { token, expiresAt: Date.now() + ctx.fallbackLifetimeS * 1000 };
}

/** A number, or a string holding one; anything else is "not given". */
function asSeconds(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** A short, quotable reason from a failed token response. */
export async function describeFailure(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  if (text === '') return `HTTP ${res.status}`;

  try {
    const body = JSON.parse(text) as {
      error?: unknown;
      error_description?: unknown;
    };
    const parts = [body.error, body.error_description].filter(
      (part): part is string => typeof part === 'string',
    );
    if (parts.length > 0) return `${parts.join(' — ')} (HTTP ${res.status})`;
  } catch {
    // Not JSON; fall through to the raw text.
  }

  return `${text.slice(0, 200)} (HTTP ${res.status})`;
}
