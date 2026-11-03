/**
 * Google OAuth credentials, for the transports that need a bearer token.
 *
 * This is the module `transport.ts` and `base.ts` were talking about when they
 * made `prepare()` async — "Gemini Enterprise exchanges a service account for
 * an OAuth token, and that is a network round trip of its own".
 *
 * It lives apart from `enterprise.ts` for three reasons. It is itself **a
 * network client** (the token exchange), so folding it in would make one file do
 * path rewriting *and* credential minting, when `enterprise.ts` should
 * read like `../azure/azure.ts`: config, capabilities, `prepare()`, done. It is the **only
 * cryptography in the package**, and isolating that keeps the fact greppable.
 * And it is not specific to that endpoint: Anthropic's models are served there
 * too (`publishers/anthropic/models/…`), and any other Google API would mint a
 * token exactly this way.
 *
 * The cache, the in-flight dedupe and the static/callback precedence are not
 * Google's either — they moved to `../auth.ts` when Azure needed the same ones.
 * What is left here is the two ways Google mints: a self-signed JWT exchanged
 * at the token endpoint, and the GCE metadata server.
 *
 * ## Still zero dependencies
 *
 * Signing uses `crypto.subtle`, a platform global, not `node:crypto`. That keeps
 * this file free of a single import — matching `http.ts`'s all-web-APIs style —
 * and means it runs unchanged on Deno, Bun and workers. "We added OAuth" is not
 * "we added a dependency".
 */

import { HelixError } from '../../core/index.js';
import { BearerAuth, describeFailure, readTokenResponse } from '../auth.js';
import type { BearerAuthConfig, MintedToken } from '../auth.js';

export type { TokenResult } from '../auth.js';

/** Where a token comes from, in order of precedence. See `GoogleAuth.token`. */
export interface GoogleAuthConfig extends BearerAuthConfig {
  /** A service account key, as parsed from the JSON Google issues. */
  credentials?: ServiceAccountKey;
  /** Defaults to `cloud-platform`, which covers Gemini Enterprise and Cloud Storage. */
  scopes?: string[];
}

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

const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

const PROVIDER = 'google';

export class GoogleAuth extends BearerAuth {
  private readonly config: GoogleAuthConfig;

  constructor(config: GoogleAuthConfig = {}) {
    super(config);
    this.config = config;
  }

  /**
   * After `accessToken` and `getAccessToken`, which `BearerAuth` handles, the
   * two ways Google mints:
   *
   * 3. `credentials` — a self-signed JWT exchanged for a token.
   * 4. nothing configured — the GCE/Cloud Run metadata server, which is *the* way
   *    this runs on Google's own compute and costs one plain request.
   */
  protected mint(): Promise<MintedToken> {
    const { credentials } = this.config;
    return credentials
      ? this.mintFromServiceAccount(credentials)
      : this.mintFromMetadata();
  }

  private async mintFromServiceAccount(
    key: ServiceAccountKey,
  ): Promise<MintedToken> {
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

    const res = await this.fetch(tokenUri, {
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

    return readTokenResponse(res, {
      provider: PROVIDER,
      vendor: 'Google',
      source: 'the token exchange',
      fallbackLifetimeS: ASSERTION_LIFETIME_S,
    });
  }

  private async mintFromMetadata(): Promise<MintedToken> {
    let res: Response;
    try {
      res = await this.fetch(METADATA_TOKEN_URL, {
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

    return readTokenResponse(res, {
      provider: PROVIDER,
      vendor: 'Google',
      source: 'the metadata server',
      fallbackLifetimeS: ASSERTION_LIFETIME_S,
    });
  }
}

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
