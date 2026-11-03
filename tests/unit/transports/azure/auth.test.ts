import { describe, it, expect, vi, afterEach } from 'vitest';
import { AzureAuth } from '../../../../src/transports/azure/auth.js';
import type { ServicePrincipal } from '../../../../src/transports/azure/auth.js';
import { isHelixError } from '../../../../src/core/index.js';

/**
 * The Azure sibling of `google/auth.test.ts`.
 *
 * No cryptography to verify here: a service principal mints with a plain
 * `client_credentials` POST. What this file exists to pin down instead is the
 * managed identity side, which is where Azure differs from Google — two HTTP
 * endpoints picked by environment, string-typed expiries, and a link-local
 * address that has to be given up on quickly.
 */

const SCOPE = 'https://ai.azure.com/.default';

const sp: ServicePrincipal = {
  tenantId: '72f988bf-0000-0000-0000-000000000000',
  clientId: 'app-client-id',
  clientSecret: 's3cret',
};

/** A token endpoint that records what it was sent. */
function tokenServer(
  body: Record<string, unknown> = { access_token: 'eyJ.minted', expires_in: 3599 },
  status = 200,
) {
  return vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  ) as unknown as typeof fetch & { mock: { calls: [string, RequestInit?][] } };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('AzureAuth — precedence', () => {
  it('uses a static accessToken without minting anything', async () => {
    // The mode the mock tier runs in: llm-mock validates a fixed bearer key on
    // /anthropic/v1 and cannot mint.
    const fetchImpl = tokenServer();
    const auth = new AzureAuth({ accessToken: 'sk-mock-key-01', scope: SCOPE, fetchImpl });

    expect(await auth.token()).toBe('sk-mock-key-01');
    expect(fetchImpl.mock.calls.length).toBe(0);
  });

  it('prefers a static accessToken over credentials', async () => {
    const fetchImpl = tokenServer();
    const auth = new AzureAuth({ accessToken: 'static', credentials: sp, scope: SCOPE, fetchImpl });

    expect(await auth.token()).toBe('static');
    expect(fetchImpl.mock.calls.length).toBe(0);
  });

  it('calls getAccessToken and prefers it over credentials', async () => {
    // The shape `@azure/identity` gives: `getToken(scope)` returns
    // `{ token, expiresOnTimestamp }`, which a one-line wrapper maps onto this.
    const fetchImpl = tokenServer();
    const getAccessToken = vi.fn(async () => ({
      token: 'from-identity-lib',
      expiresAt: Date.now() + 3_600_000,
    }));

    const auth = new AzureAuth({ getAccessToken, credentials: sp, scope: SCOPE, fetchImpl });

    expect(await auth.token()).toBe('from-identity-lib');
    expect(await auth.token()).toBe('from-identity-lib');
    expect(getAccessToken).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls.length).toBe(0);
  });

  it('calls a bare-string callback every time, since it cannot be cached', async () => {
    const getAccessToken = vi.fn(async () => 'rotating');
    const auth = new AzureAuth({ getAccessToken, scope: SCOPE });

    await auth.token();
    await auth.token();

    expect(getAccessToken).toHaveBeenCalledTimes(2);
  });
});

describe('AzureAuth — the service principal', () => {
  it('posts a client_credentials grant to the tenant token endpoint', async () => {
    const fetchImpl = tokenServer();
    const auth = new AzureAuth({ credentials: sp, scope: SCOPE, fetchImpl });

    expect(await auth.token()).toBe('eyJ.minted');

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(
      `https://login.microsoftonline.com/${sp.tenantId}/oauth2/v2.0/token`,
    );
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({
      'content-type': 'application/x-www-form-urlencoded',
    });

    const form = new URLSearchParams(init?.body as string);
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.get('client_id')).toBe(sp.clientId);
    expect(form.get('client_secret')).toBe(sp.clientSecret);
    // The v2 endpoint takes a scope with `/.default`, not a bare resource.
    expect(form.get('scope')).toBe(SCOPE);
  });

  it('honours a sovereign-cloud authority host', async () => {
    const fetchImpl = tokenServer();
    await new AzureAuth({
      credentials: { ...sp, authorityHost: 'https://login.microsoftonline.us/' },
      scope: SCOPE,
      fetchImpl,
    }).token();

    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      `https://login.microsoftonline.us/${sp.tenantId}/oauth2/v2.0/token`,
    );
  });

  it('reports a rejected secret as auth_error, quoting the AADSTS code', async () => {
    const fetchImpl = tokenServer(
      {
        error: 'invalid_client',
        error_description: 'AADSTS7000215: Invalid client secret provided.',
        error_codes: [7000215],
      },
      401,
    );

    await expect(
      new AzureAuth({ credentials: sp, scope: SCOPE, fetchImpl }).token(),
    ).rejects.toSatisfy((err: unknown) => {
      if (!isHelixError(err)) return false;
      expect(err.category).toBe('auth_error');
      expect(err.provider).toBe('azure');
      expect(err.message).toContain('AADSTS7000215');
      // Both ids are named: with several principals configured you need to know
      // which one, in which tenant, Entra refused.
      expect(err.message).toContain(sp.clientId);
      expect(err.message).toContain(sp.tenantId);
      return true;
    });
  });

  it('rejects a 200 that carries no access_token', async () => {
    const fetchImpl = tokenServer({ token_type: 'Bearer' });

    await expect(
      new AzureAuth({ credentials: sp, scope: SCOPE, fetchImpl }).token(),
    ).rejects.toThrow(/no access_token/);
  });
});

describe('AzureAuth — caching', () => {
  it('mints once and reuses the token', async () => {
    const fetchImpl = tokenServer();
    const auth = new AzureAuth({ credentials: sp, scope: SCOPE, fetchImpl });

    await auth.token();
    await auth.token();
    await auth.token();

    expect(fetchImpl.mock.calls.length).toBe(1);
  });

  it('re-mints once the token is inside the expiry margin', async () => {
    const fetchImpl = tokenServer({ access_token: 'short', expires_in: 30 });
    const auth = new AzureAuth({ credentials: sp, scope: SCOPE, fetchImpl });

    await auth.token();
    await auth.token();

    expect(fetchImpl.mock.calls.length).toBe(2);
  });

  it('mints once under concurrency rather than once per caller', async () => {
    const fetchImpl = tokenServer();
    const auth = new AzureAuth({ credentials: sp, scope: SCOPE, fetchImpl });

    const tokens = await Promise.all([auth.token(), auth.token(), auth.token()]);

    expect(tokens).toEqual(Array(3).fill('eyJ.minted'));
    expect(fetchImpl.mock.calls.length).toBe(1);
  });
});

describe('AzureAuth — managed identity', () => {
  it('asks IMDS when nothing is configured and no App Service endpoint is set', async () => {
    vi.stubEnv('IDENTITY_ENDPOINT', '');
    // IMDS types every number as a string. A strict `typeof === 'number'` read
    // would silently fall back to a guessed lifetime.
    const fetchImpl = tokenServer({
      access_token: 'imds',
      expires_in: '3599',
      expires_on: String(Math.floor(Date.now() / 1000) + 3599),
      resource: 'https://ai.azure.com',
      token_type: 'Bearer',
    });
    const auth = new AzureAuth({ scope: SCOPE, fetchImpl });

    expect(await auth.token()).toBe('imds');
    // Cached: the string expiry was understood.
    expect(await auth.token()).toBe('imds');
    expect(fetchImpl.mock.calls.length).toBe(1);

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    const parsed = new URL(url as string);
    expect(parsed.origin).toBe('http://169.254.169.254');
    expect(parsed.pathname).toBe('/metadata/identity/oauth2/token');
    expect(parsed.searchParams.get('api-version')).toBe('2018-02-01');
    // IMDS takes a bare resource, not a `/.default` scope.
    expect(parsed.searchParams.get('resource')).toBe('https://ai.azure.com');
    expect(parsed.searchParams.get('client_id')).toBeNull();
    expect(init?.headers).toMatchObject({ metadata: 'true' });
    // The probe must not hang on a link-local address off Azure.
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('names a user-assigned identity by client_id', async () => {
    vi.stubEnv('IDENTITY_ENDPOINT', '');
    const fetchImpl = tokenServer();
    await new AzureAuth({ scope: SCOPE, managedIdentityClientId: 'uai-client', fetchImpl }).token();

    expect(new URL(fetchImpl.mock.calls[0]?.[0] as string).searchParams.get('client_id')).toBe(
      'uai-client',
    );
  });

  it('uses the App Service endpoint when the platform publishes one', async () => {
    vi.stubEnv('IDENTITY_ENDPOINT', 'http://127.0.0.1:41932/msi/token');
    vi.stubEnv('IDENTITY_HEADER', 'header-secret');
    // App Service's 2019-08-01 answers with `expires_on` only, as a string.
    const fetchImpl = tokenServer({
      access_token: 'app-service',
      expires_on: String(Math.floor(Date.now() / 1000) + 3600),
      resource: 'https://ai.azure.com',
      token_type: 'Bearer',
    });
    const auth = new AzureAuth({ scope: SCOPE, fetchImpl });

    expect(await auth.token()).toBe('app-service');
    expect(await auth.token()).toBe('app-service');
    expect(fetchImpl.mock.calls.length).toBe(1);

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    const parsed = new URL(url as string);
    expect(parsed.origin).toBe('http://127.0.0.1:41932');
    expect(parsed.pathname).toBe('/msi/token');
    expect(parsed.searchParams.get('api-version')).toBe('2019-08-01');
    expect(parsed.searchParams.get('resource')).toBe('https://ai.azure.com');
    expect(init?.headers).toMatchObject({ 'x-identity-header': 'header-secret' });
  });

  it('explains a refusal in terms of the host, not the request', async () => {
    vi.stubEnv('IDENTITY_ENDPOINT', '');
    // What IMDS says when no identity is assigned to the VM.
    const fetchImpl = tokenServer(
      { error: 'invalid_request', error_description: 'Identity not found' },
      400,
    );

    await expect(new AzureAuth({ scope: SCOPE, fetchImpl }).token()).rejects.toSatisfy(
      (err: unknown) => {
        if (!isHelixError(err)) return false;
        expect(err.category).toBe('auth_error');
        expect(err.message).toContain('Identity not found');
        expect(err.message).toContain('identity is assigned');
        return true;
      },
    );
  });

  it('names every way out when nothing is configured and no endpoint answers', async () => {
    vi.stubEnv('IDENTITY_ENDPOINT', '');
    // Off Azure the probe times out; the raw AbortError says nothing useful.
    const fetchImpl = vi.fn(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as unknown as typeof fetch;

    await expect(new AzureAuth({ scope: SCOPE, fetchImpl }).token()).rejects.toSatisfy(
      (err: unknown) => {
        if (!isHelixError(err)) return false;
        expect(err.category).toBe('auth_error');
        expect(err.message).toContain('credentials');
        expect(err.message).toContain('accessToken');
        expect(err.message).toContain('getAccessToken');
        expect(err.message).toContain('@azure/identity');
        return true;
      },
    );
  });
});
