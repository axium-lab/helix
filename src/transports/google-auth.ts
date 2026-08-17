/**
 * Google OAuth credentials, for the transports that need a bearer token.
 *
 * This is the module `transport.ts` and `base.ts` were talking about when they
 * made `prepare()` async — "Gemini Enterprise exchanges a service account for
 * an OAuth token, and that is a network round trip of its own".
 *
 * It lives apart from `gemini-enterprise.ts` for three reasons. It is itself **a
 * network client** (the token exchange), so folding it in would make one file do
 * path rewriting *and* credential minting, when `gemini-enterprise.ts` should
 * read like `azure.ts`: config, capabilities, `prepare()`, done. It is the **only
 * cryptography in the package**, and isolating that keeps the fact greppable.
 * And it is not specific to that endpoint: Anthropic's models are served there
 * too (`publishers/anthropic/models/…`), and any other Google API would mint a
 * token exactly this way.
 *
 * ## Still zero dependencies
 *
 * Signing uses `crypto.subtle`, a platform global, not `node:crypto`. That keeps
 * this file free of a single import — matching `http.ts`'s all-web-APIs style —
 * and means it runs unchanged on Deno, Bun and workers. "We added OAuth" is not
 * "we added a dependency".
 */

import { HelixError } from '../core/index.js';

/** Where a token comes from, in order of precedence. See `GoogleAuth.token`. */
export interface GoogleAuthConfig {
  /**
   * A token someone else already minted.
   *
   * Not merely an escape hatch: it is what makes this testable against a real
   * HTTP server. llm-mock accepts a fixed bearer key and cannot mint anything, so
   * without this the mock tier would have no Gemini Enterprise coverage at all.
   */
  accessToken?: string;
  /**
   * Delegation.
   *
   * Anyone already running `google-auth-library`, Workload Identity Federation or
   * an impersonation chain plugs it in here in one line, and Helix keeps its
   * zero-dependency promise. Return `{ token, expiresAt }` to have the result
   * cached; return a bare string to own the caching yourself, in which case this
   * is called on every request.
   */
  getAccessToken?: () => TokenResult | Promise<TokenResult>;
  /** A service account key, as parsed from the JSON Google issues. */
  credentials?: ServiceAccountKey;
  /** Defaults to `cloud-platform`, which covers Gemini Enterprise and Cloud Storage. */
  scopes?: string[];
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
}

export type TokenResult = string | { token: string; expiresAt: number };

/**
 * The fields we use out of a service account JSON key.
 *
 * Deliberately a subset: the file also carries `project_id`, `private_key_id`,
 * `client_id` and three URLs, none of which the JWT flow needs. Typing only what
 * is read means a caller can pass the whole parsed file and nothing here depends
 * on fields Google might change.
 */
export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  /** Overridable for the odd private or emulated deployment. */
  token_uri?: string;
}

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const DEFAULT_SCOPES = ['https://www.googleapis.com/auth/cloud-platform'];
const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

/** One hour, the maximum Google accepts for a self-signed assertion. */
const ASSERTION_LIFETIME_S = 3600;

/**
 * Refresh this long before the token actually expires.
 *
 * Covers clock skew between us and Google, plus the flight time of the request
 * the token is about to be used on.
 */
const EXPIRY_MARGIN_MS = 60_000;

const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

interface CachedToken {
  token: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export class GoogleAuth {
  private readonly config: GoogleAuthConfig;
  private cached?: CachedToken;
  /**
   * The mint in progress, if any.
   *
   * Without it, ten concurrent requests arriving on a cold cache each start their
   * own token exchange — ten round trips where one would do, and Google rate
   * limits the token endpoint. Sharing the promise makes the extra nine wait for
   * the first.
   */
  private inFlight: Promise<string> | undefined;

  constructor(config: GoogleAuthConfig = {}) {
    this.config = config;
  }

  /**
   * A usable access token, minted or cached.
   *
   * The four ways, in precedence order:
   *
   * 1. `accessToken` — used as given, never cached or refreshed, because we have
   *    no idea when it expires and the caller clearly owns its lifecycle.
   * 2. `getAccessToken()` — cached only if it says when it expires.
   * 3. `credentials` — a self-signed JWT exchanged for a token.
   * 4. nothing configured — the GCE/Cloud Run metadata server, which is *the* way
   *    this runs on Google's own compute and costs one plain request.
   */
  async token(): Promise<string> {
    const { accessToken } = this.config;
    if (accessToken !== undefined && accessToken !== '') return accessToken;

    const cached = this.cached;
    if (cached && Date.now() < cached.expiresAt - EXPIRY_MARGIN_MS) {
      return cached.token;
    }

    // Join the mint already running rather than starting a second one.
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.mint().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async mint(): Promise<string> {
    const { getAccessToken, credentials } = this.config;

    if (getAccessToken) {
      const result = await getAccessToken();
      if (typeof result === 'string') return result;
      this.cached = { token: result.token, expiresAt: result.expiresAt };
      return result.token;
    }

    const minted = credentials
      ? await this.mintFromServiceAccount(credentials)
      : await this.mintFromMetadata();

    this.cached = minted;
    return minted.token;
  }

  private async mintFromServiceAccount(
    key: ServiceAccountKey,
  ): Promise<CachedToken> {
    const tokenUri = key.token_uri ?? DEFAULT_TOKEN_URI;
    const assertion = await signAssertion(
      key,
      tokenUri,
      this.config.scopes ?? DEFAULT_SCOPES,
    );

    const body = new URLSearchParams({
      grant_type: JWT_BEARER_GRANT,
      assertion,
    });

    const res = await this.post(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!res.ok) {
      // Google answers `{error, error_description}` here — a different envelope
      // from the API's `{error:{code,message,status}}`, so it is read locally
      // rather than handed to the gemini dialect's decoder.
      const detail = await describeFailure(res);
      throw new HelixError({
        category: 'auth_error',
        message:
          `Google rejected the service account assertion for ` +
          `'${key.client_email}': ${detail}`,
        provider: PROVIDER,
        httpStatus: res.status,
      });
    }

    return readTokenResponse(res, 'the token exchange');
  }

  private async mintFromMetadata(): Promise<CachedToken> {
    let res: Response;
    try {
      res = await this.post(METADATA_TOKEN_URL, {
        headers: { 'metadata-flavor': 'Google' },
      });
    } catch (cause) {
      // Off GCP this is a connection refused, which as a raw error is baffling on
      // a laptop. The message has to name every way out, because reaching here at
      // all means nothing was configured.
      throw new HelixError({
        category: 'auth_error',
        message:
          'No Google credentials configured, and the GCE metadata server is ' +
          'unreachable (expected outside Google Cloud). Pass one of: ' +
          '`credentials` (a parsed service account JSON key), `accessToken` (a ' +
          'token you minted), or `getAccessToken` (a callback, e.g. wrapping ' +
          'google-auth-library).',
        provider: PROVIDER,
        cause,
      });
    }

    if (!res.ok) {
      throw new HelixError({
        category: 'auth_error',
        message:
          `The GCE metadata server refused to issue a token: ` +
          `${await describeFailure(res)}. Check that a service account is ` +
          `attached to this instance and has the scopes you need.`,
        provider: PROVIDER,
        httpStatus: res.status,
      });
    }

    return readTokenResponse(res, 'the metadata server');
  }

  private post(url: string, init: RequestInit): Promise<Response> {
    const impl = this.config.fetchImpl ?? globalThis.fetch;
    return impl(url, init);
  }
}

const PROVIDER = 'google';

/* ─────────────────────────── the JWT assertion ─────────────────────────── */

/**
 * A self-signed JWT that Google will trade for an access token.
 *
 * `aud` must be the token endpoint being posted to, not the API being called —
 * a detail that produces a flat `invalid_grant` when got wrong.
 */
async function signAssertion(
  key: ServiceAccountKey,
  tokenUri: string,
  scopes: string[],
): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000);

  const header = base64url(
    new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })),
  );
  const claims = base64url(
    new TextEncoder().encode(
      JSON.stringify({
        iss: key.client_email,
        scope: scopes.join(' '),
        aud: tokenUri,
        iat: issuedAt,
        exp: issuedAt + ASSERTION_LIFETIME_S,
      }),
    ),
  );

  const signingInput = `${header}.${claims}`;
  const privateKey = await importPrivateKey(key.private_key);
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    new TextEncoder().encode(signingInput),
  );

  return `${signingInput}.${base64url(new Uint8Array(signature))}`;
}

/**
 * Inferred rather than written as `CryptoKey`.
 *
 * `tsconfig` sets `lib: ["ES2022"]` with no DOM, so the global type name is not
 * in scope even though the value is. Deriving it from the call keeps this file
 * working without widening `lib` for the whole package.
 */
type SigningKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

async function importPrivateKey(pem: string): Promise<SigningKey> {
  try {
    return await crypto.subtle.importKey(
      'pkcs8',
      pemToDer(pem),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    );
  } catch (cause) {
    throw new HelixError({
      category: 'auth_error',
      message:
        'The service account private key could not be read. It must be the ' +
        'PKCS#8 PEM Google issues, beginning "-----BEGIN PRIVATE KEY-----".',
      provider: PROVIDER,
      cause,
    });
  }
}

/**
 * PEM → DER.
 *
 * The `\n` normalisation is not incidental. A key round-tripped through an
 * environment variable arrives with **literal backslash-n** rather than
 * newlines, because that is how JSON encodes it and `.env` files do not unescape.
 * Without this line every first-time user hits the same opaque parse failure.
 */
function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/\\n/g, '\n')
    .replace(/-----[A-Z ]+-----/g, '')
    .replace(/\s+/g, '');

  const binary = atob(body);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) der[i] = binary.charCodeAt(i);
  return der;
}

/** Base64url: the JWT alphabet, unpadded. */
function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/* ───────────────────────────── shared reading ───────────────────────────── */

async function readTokenResponse(
  res: Response,
  source: string,
): Promise<CachedToken> {
  const payload = (await res.json().catch(() => null)) as {
    access_token?: unknown;
    expires_in?: unknown;
  } | null;

  const token = payload?.access_token;
  if (typeof token !== 'string' || token === '') {
    throw new HelixError({
      category: 'auth_error',
      message: `Google accepted ${source} but returned no access_token.`,
      provider: PROVIDER,
      httpStatus: res.status,
    });
  }

  // Google always sends `expires_in`, but treating its absence as "already
  // expired" would spin; falling back to the assertion lifetime is the safe read.
  const lifetime =
    typeof payload?.expires_in === 'number'
      ? payload.expires_in
      : ASSERTION_LIFETIME_S;

  return { token, expiresAt: Date.now() + lifetime * 1000 };
}

/** A short, quotable reason from a failed token response. */
async function describeFailure(res: Response): Promise<string> {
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
