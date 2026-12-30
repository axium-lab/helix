import { describe, it, expect, vi, beforeAll } from 'vitest';
import { GoogleAuth } from '../../../../src/transports/google/auth.js';
import type { ServiceAccountKey } from '../../../../src/transports/google/auth.js';
import { isHelixError } from '../../../../src/core/index.js';

/**
 * The only cryptography in the package.
 *
 * No fixtures and no secrets: the key pair is generated here, which is also what
 * lets the signature be **verified** rather than merely inspected. A JWT that
 * looks well-formed and does not verify is exactly the bug this file exists to
 * catch, and asserting on its shape alone would miss it.
 */

let key: ServiceAccountKey;
let publicKey: Awaited<ReturnType<typeof crypto.subtle.importKey>>;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );

  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  key = {
    client_email: 'helix-test@example.iam.gserviceaccount.com',
    private_key: toPem(new Uint8Array(pkcs8)),
  };
  publicKey = pair.publicKey;
});

function toPem(der: Uint8Array): string {
  let binary = '';
  for (const byte of der) binary += String.fromCharCode(byte);
  const body = btoa(binary).replace(/(.{64})/g, '$1\n');
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
}

function fromBase64url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const decodeSegment = (segment: string): any =>
  JSON.parse(new TextDecoder().decode(fromBase64url(segment)));

/** A token endpoint that records what it was sent. */
function tokenServer(
  body: Record<string, unknown> = { access_token: 'ya29.minted', expires_in: 3600 },
  status = 200,
) {
  return vi.fn(
    async (_url: string, init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  ) as unknown as typeof fetch & { mock: { calls: [string, RequestInit?][] } };
}

describe('GoogleAuth — precedence', () => {
  it('uses a static accessToken without minting anything', async () => {
    // The mode the mock tier runs in: llm-mock validates a fixed bearer key and
    // cannot mint, so without this Gemini Enterprise would have no HTTP coverage at all.
    const fetchImpl = tokenServer();
    const auth = new GoogleAuth({ accessToken: 'sk-mock-key-01', fetchImpl });

    expect(await auth.token()).toBe('sk-mock-key-01');
    expect(fetchImpl.mock.calls.length).toBe(0);
  });

  it('prefers a static accessToken over credentials', async () => {
    const fetchImpl = tokenServer();
    const auth = new GoogleAuth({
      accessToken: 'static',
      credentials: key,
      fetchImpl,
    });

    expect(await auth.token()).toBe('static');
    expect(fetchImpl.mock.calls.length).toBe(0);
  });

  it('calls getAccessToken and prefers it over credentials', async () => {
    const fetchImpl = tokenServer();
    const getAccessToken = vi.fn(async () => 'from-callback');

    const auth = new GoogleAuth({ getAccessToken, credentials: key, fetchImpl });

    expect(await auth.token()).toBe('from-callback');
    expect(getAccessToken).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls.length).toBe(0);
  });

  it('calls a bare-string callback every time, since it cannot be cached', async () => {
    // A string says nothing about when it expires, so the callback owns caching.
    const getAccessToken = vi.fn(async () => 'rotating');
    const auth = new GoogleAuth({ getAccessToken });

    await auth.token();
    await auth.token();

    expect(getAccessToken).toHaveBeenCalledTimes(2);
  });

  it('caches a callback result that says when it expires', async () => {
    const getAccessToken = vi.fn(async () => ({
      token: 'dated',
      expiresAt: Date.now() + 3_600_000,
    }));
    const auth = new GoogleAuth({ getAccessToken });

    expect(await auth.token()).toBe('dated');
    expect(await auth.token()).toBe('dated');
    expect(getAccessToken).toHaveBeenCalledTimes(1);
  });
});

describe('GoogleAuth — the JWT assertion', () => {
  it('posts a form-encoded jwt-bearer grant to the token endpoint', async () => {
    const fetchImpl = tokenServer();
    const auth = new GoogleAuth({ credentials: key, fetchImpl });

    expect(await auth.token()).toBe('ya29.minted');

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('https://oauth2.googleapis.com/token');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({
      'content-type': 'application/x-www-form-urlencoded',
    });

    const form = new URLSearchParams(init?.body as string);
    expect(form.get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
    );
    expect(form.get('assertion')).toBeTruthy();
  });

  it('signs a header and claims Google will accept', async () => {
    const fetchImpl = tokenServer();
    await new GoogleAuth({ credentials: key, fetchImpl }).token();

    const assertion = new URLSearchParams(
      fetchImpl.mock.calls[0]?.[1]?.body as string,
    ).get('assertion') as string;

    const [header, claims] = assertion.split('.');
    expect(decodeSegment(header as string)).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });

    const payload = decodeSegment(claims as string);
    expect(payload.iss).toBe(key.client_email);
    expect(payload.scope).toBe('https://www.googleapis.com/auth/cloud-platform');
    // `aud` is the token endpoint, not the API being called. Getting this wrong
    // produces a flat `invalid_grant` with no clue in it.
    expect(payload.aud).toBe('https://oauth2.googleapis.com/token');
    expect(payload.exp - payload.iat).toBe(3600);
  });

  it('produces a signature that verifies against the public key', async () => {
    // The assertion that makes the rest meaningful: shape can be right while the
    // base64url encoding or the signing input is subtly wrong.
    const fetchImpl = tokenServer();
    await new GoogleAuth({ credentials: key, fetchImpl }).token();

    const assertion = new URLSearchParams(
      fetchImpl.mock.calls[0]?.[1]?.body as string,
    ).get('assertion') as string;

    const [header, claims, signature] = assertion.split('.');
    const verified = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      publicKey,
      fromBase64url(signature as string),
      new TextEncoder().encode(`${header}.${claims}`),
    );

    expect(verified).toBe(true);
  });

  it('accepts a private key whose newlines were escaped by an env var', async () => {
    // A key round-tripped through `.env` arrives with literal backslash-n. Every
    // first-time user hits this, and without normalisation it is an opaque parse
    // failure.
    const escaped: ServiceAccountKey = {
      ...key,
      private_key: key.private_key.replace(/\n/g, '\\n'),
    };

    const fetchImpl = tokenServer();
    expect(
      await new GoogleAuth({ credentials: escaped, fetchImpl }).token(),
    ).toBe('ya29.minted');
  });

  it('honours a custom token_uri, in the request and in the audience', async () => {
    const fetchImpl = tokenServer();
    await new GoogleAuth({
      credentials: { ...key, token_uri: 'https://oauth.example/token' },
      fetchImpl,
    }).token();

    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://oauth.example/token');

    const assertion = new URLSearchParams(
      fetchImpl.mock.calls[0]?.[1]?.body as string,
    ).get('assertion') as string;
    expect(decodeSegment(assertion.split('.')[1] as string).aud).toBe(
      'https://oauth.example/token',
    );
  });

  it('joins custom scopes with spaces', async () => {
    const fetchImpl = tokenServer();
    await new GoogleAuth({
      credentials: key,
      scopes: ['https://www.googleapis.com/auth/devstorage.read_write', 'openid'],
      fetchImpl,
    }).token();

    const assertion = new URLSearchParams(
      fetchImpl.mock.calls[0]?.[1]?.body as string,
    ).get('assertion') as string;
    expect(decodeSegment(assertion.split('.')[1] as string).scope).toBe(
      'https://www.googleapis.com/auth/devstorage.read_write openid',
    );
  });
});

describe('GoogleAuth — caching', () => {
  it('mints once and reuses the token', async () => {
    const fetchImpl = tokenServer();
    const auth = new GoogleAuth({ credentials: key, fetchImpl });

    await auth.token();
    await auth.token();
    await auth.token();

    expect(fetchImpl.mock.calls.length).toBe(1);
  });

  it('re-mints once the token is inside the expiry margin', async () => {
    // `expires_in: 30` is already within the 60 s skew margin, so the second call
    // must not trust it.
    const fetchImpl = tokenServer({ access_token: 'short', expires_in: 30 });
    const auth = new GoogleAuth({ credentials: key, fetchImpl });

    await auth.token();
    await auth.token();

    expect(fetchImpl.mock.calls.length).toBe(2);
  });

  it('mints once under concurrency rather than once per caller', async () => {
    // Without a shared in-flight promise this is five token exchanges, and Google
    // rate limits that endpoint.
    const fetchImpl = tokenServer();
    const auth = new GoogleAuth({ credentials: key, fetchImpl });

    const tokens = await Promise.all([
      auth.token(),
      auth.token(),
      auth.token(),
      auth.token(),
      auth.token(),
    ]);

    expect(tokens).toEqual(Array(5).fill('ya29.minted'));
    expect(fetchImpl.mock.calls.length).toBe(1);
  });

  it('does not share a token between instances', async () => {
    // Two Helix instances with different service accounts must not see each
    // other's credentials — which is why the cache is per-instance, not module
    // level.
    const first = tokenServer({ access_token: 'first', expires_in: 3600 });
    const second = tokenServer({ access_token: 'second', expires_in: 3600 });

    expect(await new GoogleAuth({ credentials: key, fetchImpl: first }).token()).toBe(
      'first',
    );
    expect(
      await new GoogleAuth({ credentials: key, fetchImpl: second }).token(),
    ).toBe('second');
  });
});

describe('GoogleAuth — tokenWithExpiry', () => {
  it('returns a service account token with the expiry Google gave it', async () => {
    const fetchImpl = tokenServer();
    const auth = new GoogleAuth({ credentials: key, fetchImpl });

    const before = Date.now();
    const { token, expiresAt } = await auth.tokenWithExpiry();
    const after = Date.now();

    expect(token).toBe('ya29.minted');
    expect(expiresAt).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(expiresAt).toBeLessThanOrEqual(after + 3_600_000);
  });

  it('reports what a metadata server token has left, not a full hour', async () => {
    // The metadata server hands out a token it already holds, so `expires_in` is
    // the remainder of its life. A caller caching on a fixed TTL would serve it
    // dead; this is the number that prevents that, and it is the real expiry —
    // the 60 s refresh margin is not taken off.
    const fetchImpl = tokenServer({ access_token: 'gce', expires_in: 240 });
    const auth = new GoogleAuth({ fetchImpl });

    const before = Date.now();
    const { token, expiresAt } = await auth.tokenWithExpiry();
    const after = Date.now();

    expect(token).toBe('gce');
    expect(expiresAt).toBeGreaterThanOrEqual(before + 240_000);
    expect(expiresAt).toBeLessThanOrEqual(after + 240_000);
  });

  it('has no expiry to report for a static token or a bare-string callback', async () => {
    expect(await new GoogleAuth({ accessToken: 'static' }).tokenWithExpiry()).toEqual({
      token: 'static',
    });
    expect(
      await new GoogleAuth({ getAccessToken: () => 'rotating' }).tokenWithExpiry(),
    ).toEqual({ token: 'rotating' });
  });

  it('shares the cache and the in-flight mint with token()', async () => {
    const fetchImpl = tokenServer();
    const auth = new GoogleAuth({ credentials: key, fetchImpl });

    const [plain, dated] = await Promise.all([auth.token(), auth.tokenWithExpiry()]);
    const again = await auth.tokenWithExpiry();

    expect(plain).toBe('ya29.minted');
    expect(again).toEqual(dated);
    expect(fetchImpl.mock.calls.length).toBe(1);
  });
});

describe('GoogleAuth — failures', () => {
  it('reports a rejected assertion as auth_error, quoting Google', async () => {
    const fetchImpl = tokenServer(
      { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' },
      400,
    );

    await expect(
      new GoogleAuth({ credentials: key, fetchImpl }).token(),
    ).rejects.toSatisfy((err: unknown) => {
      if (!isHelixError(err)) return false;
      expect(err.category).toBe('auth_error');
      expect(err.message).toContain('invalid_grant');
      expect(err.message).toContain('Invalid JWT Signature.');
      // The account is named, because with several configured you need to know
      // which one Google refused.
      expect(err.message).toContain(key.client_email);
      return true;
    });
  });

  it('rejects a 200 that carries no access_token', async () => {
    const fetchImpl = tokenServer({ token_type: 'Bearer' });

    await expect(
      new GoogleAuth({ credentials: key, fetchImpl }).token(),
    ).rejects.toThrow(/no access_token/);
  });

  it('rejects an unreadable private key with an actionable message', async () => {
    const fetchImpl = tokenServer();
    const auth = new GoogleAuth({
      credentials: { ...key, private_key: 'not a pem' },
      fetchImpl,
    });

    await expect(auth.token()).rejects.toSatisfy((err: unknown) => {
      if (!isHelixError(err)) return false;
      expect(err.category).toBe('auth_error');
      expect(err.message).toContain('PKCS#8');
      return true;
    });
  });

  it('names every way out when nothing is configured and there is no metadata server', async () => {
    // Off GCP this is a connection refused, which as a raw error is baffling on a
    // laptop. Reaching here means nothing was configured, so the message has to
    // enumerate the options.
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;

    await expect(new GoogleAuth({ fetchImpl }).token()).rejects.toSatisfy(
      (err: unknown) => {
        if (!isHelixError(err)) return false;
        expect(err.category).toBe('auth_error');
        expect(err.message).toContain('credentials');
        expect(err.message).toContain('accessToken');
        expect(err.message).toContain('getAccessToken');
        return true;
      },
    );
  });
});

describe('GoogleAuth — the metadata server', () => {
  it('asks the instance service account when nothing else is configured', async () => {
    const fetchImpl = tokenServer({ access_token: 'gce', expires_in: 3599 });
    const auth = new GoogleAuth({ fetchImpl });

    expect(await auth.token()).toBe('gce');

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toContain('metadata.google.internal');
    expect(init?.headers).toMatchObject({ 'metadata-flavor': 'Google' });
  });

  it('explains a refusal in terms of the instance, not the request', async () => {
    const fetchImpl = tokenServer({ error: 'insufficient_scope' }, 403);

    await expect(new GoogleAuth({ fetchImpl }).token()).rejects.toThrow(
      /service account is attached/,
    );
  });
});
