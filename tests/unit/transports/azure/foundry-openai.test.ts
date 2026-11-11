import { describe, it, expect, vi } from 'vitest';
import { FoundryOpenAITransport } from '../../../../src/transports/azure/foundry-openai.js';
import { transports } from '../../../../src/transports/index.js';
import { Helix } from '../../../../src/sdk/index.js';
import { isHelixError } from '../../../../src/core/index.js';
import type { WireRequest } from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';

type Init = { method: string; headers: Record<string, string>; body?: string };
type FetchArgs = [url: string, init?: Init];

const okFetch = (body: unknown = { ok: true }) =>
  vi.fn(
    async (..._args: FetchArgs) =>
      new Response(JSON.stringify(body), { status: 200 }),
  );

/** What the dialect hands over: an OpenAI path and a JSON body with the deployment in it. */
const POST: WireRequest = {
  method: 'POST',
  path: '/v1/chat/completions',
  headers: { 'content-type': 'application/json' },
  body: { model: 'grok-4-1-fast-non-reasoning', messages: [] },
};

const config = { apiKey: 'azure-key', resource: 'my-resource' };

/**
 * The OpenAI door of a Foundry resource: the `openai` dialect behind the v1 route.
 *
 * Like `AzureTransport`, not a line of translation was written for it. Unlike
 * `AzureTransport`, it rewrites nothing: the v1 route is OpenAI's layout under a
 * prefix, so the transport is the prefix plus a credential.
 */

describe('FoundryOpenAITransport — same dialect, different address', () => {
  it('speaks the openai dialect and claims the full surface', () => {
    const transport = new FoundryOpenAITransport(config);
    expect(transport.dialect).toBe('openai');
    expect(transport.capabilities).toEqual({
      streaming: true,
      files: true,
      models: true,
      tools: true,
      responseState: true,
    });
    expect(transports.foundryOpenAI(config)).toBeInstanceOf(FoundryOpenAITransport);
  });

  it('authenticates with api-key, not a bearer token', async () => {
    const prepared = await new FoundryOpenAITransport(config).prepare(POST);

    expect(prepared.headers).toEqual({
      'api-key': 'azure-key',
      'content-type': 'application/json',
    });
    expect(prepared.headers?.authorization).toBeUndefined();
    // A transport carries the envelope; it does not read the letter.
    expect(prepared.body).toEqual(POST.body);
  });

  it('never forwards a credential that arrived on the envelope', async () => {
    // A proxied client may have sent its own key in any of the three headers
    // Azure or OpenAI would honour; the resource gets ours only.
    const prepared = await new FoundryOpenAITransport(config).prepare({
      ...POST,
      headers: {
        ...POST.headers,
        'X-Api-Key': 'theirs',
        'Api-Key': 'theirs',
        Authorization: 'Bearer theirs',
      },
    });
    expect(prepared.headers?.['api-key']).toBe('azure-key');
    expect(prepared.headers?.['x-api-key']).toBeUndefined();
    expect(prepared.headers?.authorization).toBeUndefined();
  });

  it('prefixes every path with /openai, known to the dialect or not', async () => {
    const fetchImpl = okFetch();
    const transport = new FoundryOpenAITransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await transport.send(POST);
    await transport.send({ method: 'POST', path: '/v1/responses', body: {} });
    await transport.send({ method: 'GET', path: '/v1/responses/resp_1' });
    await transport.send({ method: 'GET', path: '/v1/models' });
    await transport.send({ method: 'GET', path: '/v1/files/file_1' });
    // Nothing in Helix emits these. A pass-through proxy does, and the
    // deployments door would have sent them to a 404.
    await transport.send({ method: 'POST', path: '/v1/embeddings', body: {} });
    await transport.send({ method: 'GET', path: '/v1/files/file_1/content' });

    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
      'https://my-resource.services.ai.azure.com/openai/v1/chat/completions',
      'https://my-resource.services.ai.azure.com/openai/v1/responses',
      'https://my-resource.services.ai.azure.com/openai/v1/responses/resp_1',
      'https://my-resource.services.ai.azure.com/openai/v1/models',
      'https://my-resource.services.ai.azure.com/openai/v1/files/file_1',
      'https://my-resource.services.ai.azure.com/openai/v1/embeddings',
      'https://my-resource.services.ai.azure.com/openai/v1/files/file_1/content',
    ]);
    // No api-version on this door, and the model stays in the body.
    expect(fetchImpl.mock.calls[0]?.[0]).not.toContain('api-version');
    expect(JSON.parse(fetchImpl.mock.calls[0]?.[1]?.body ?? '{}')).toMatchObject({
      model: 'grok-4-1-fast-non-reasoning',
    });
  });

  it('keeps a query string the client sent', async () => {
    const fetchImpl = okFetch();
    await new FoundryOpenAITransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({ method: 'GET', path: '/v1/files', query: { purpose: 'user_data' } });

    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://my-resource.services.ai.azure.com/openai/v1/files?purpose=user_data',
    );
  });

  it('asks for an event stream when streaming', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          { status: 200 },
        ),
    );
    const chunks: string[] = [];
    for await (const chunk of new FoundryOpenAITransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).sendStream(POST)) {
      chunks.push(new TextDecoder().decode(chunk));
    }
    expect(chunks.join('')).toContain('[DONE]');
    expect(fetchImpl.mock.calls[0]?.[1]?.headers.accept).toBe('text/event-stream');
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://my-resource.services.ai.azure.com/openai/v1/chat/completions',
    );
  });

  it('returns an error status as data rather than throwing', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response('{"error":{"code":"401","message":"Access denied"}}', { status: 401 }),
    );
    const res = await new FoundryOpenAITransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(POST);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: { code: '401' } });
  });

  it('names the endpoint in a connection error', async () => {
    const fetchImpl = vi.fn(async (..._args: FetchArgs) => {
      throw new TypeError('fetch failed');
    });
    await expect(
      new FoundryOpenAITransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }).send(POST),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isHelixError(err) && err.category === 'connection_error' && err.provider === 'foundry',
    );
  });
});

describe('FoundryOpenAITransport — the origin', () => {
  const urlOf = async (cfg: ConstructorParameters<typeof FoundryOpenAITransport>[0]) => {
    const fetchImpl = okFetch();
    await new FoundryOpenAITransport({
      ...cfg,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(POST);
    return fetchImpl.mock.calls[0]?.[0] ?? '';
  };

  it('builds the host from the resource name', async () => {
    expect(await urlOf({ apiKey: 'k', resource: 'acme-prod' })).toBe(
      'https://acme-prod.services.ai.azure.com/openai/v1/chat/completions',
    );
  });

  it('accepts a base URL instead, with or without the prefix the portal shows', async () => {
    const expected = 'https://acme.services.ai.azure.com/openai/v1/chat/completions';
    expect(await urlOf({ apiKey: 'k', baseUrl: 'https://acme.services.ai.azure.com' })).toBe(expected);
    expect(await urlOf({ apiKey: 'k', baseUrl: 'https://acme.services.ai.azure.com/' })).toBe(expected);
    expect(await urlOf({ apiKey: 'k', baseUrl: 'https://acme.services.ai.azure.com/openai' })).toBe(expected);
    // The form the OpenAI SDK docs give as `base_url` for Azure.
    expect(await urlOf({ apiKey: 'k', baseUrl: 'https://acme.services.ai.azure.com/openai/v1' })).toBe(expected);
  });

  it('serves a classic Azure OpenAI host just the same', async () => {
    // The v1 route is served on both hosts; the name says Foundry, the address
    // need not.
    expect(await urlOf({ apiKey: 'k', baseUrl: 'https://acme.openai.azure.com' })).toBe(
      'https://acme.openai.azure.com/openai/v1/chat/completions',
    );
  });

  it('lets a mock root stand in for the resource', async () => {
    // llm-mock serves /openai/v1 at its root — the prefix this transport adds.
    expect(await urlOf({ apiKey: 'k', baseUrl: 'https://mock.example' })).toBe(
      'https://mock.example/openai/v1/chat/completions',
    );
  });

  it('refuses both, neither, or a resource that is not a bare name', () => {
    const invalid = (cfg: ConstructorParameters<typeof FoundryOpenAITransport>[0]) => {
      try {
        new FoundryOpenAITransport(cfg);
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (isHelixError(err)) {
          expect(err.category).toBe('invalid_request');
          expect(err.provider).toBe('foundry');
        }
      }
    };

    invalid({ apiKey: 'k', resource: 'acme', baseUrl: 'https://acme.services.ai.azure.com' });
    invalid({ apiKey: 'k' });
    invalid({ apiKey: 'k', resource: 'acme.services.ai.azure.com' });
    invalid({ apiKey: 'k', resource: '' });
  });
});

describe('FoundryOpenAITransport — zero translation code', () => {
  it('runs a full generation through the unmodified openai dialect', async () => {
    // The payoff: the door needed no dialect, no mapper, no fixtures of its own.
    const fetchImpl = okFetch(loadFixture('openai', 'simple.response.json'));
    const helix = new Helix({
      transport: new FoundryOpenAITransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    const res = await helix.responses.create({
      model: 'grok-4-1-fast-non-reasoning',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    });

    expect(res.object).toBe('response');
    expect(res.output_text.length).toBeGreaterThan(0);
    expect(res.metadata.provider).toBe('openai');

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('https://my-resource.services.ai.azure.com/openai/v1/chat/completions');
    expect(init?.headers['api-key']).toBe('azure-key');
    // The deployment name travels in the body, untouched.
    expect(JSON.parse(init?.body ?? '{}')).toMatchObject({ model: 'grok-4-1-fast-non-reasoning' });
  });
});

describe('FoundryOpenAITransport — Microsoft Entra ID', () => {
  const tokenOk = { access_token: 'eyJ.entra', expires_in: 3599 };

  it('sends a bearer token instead of api-key when no key is configured', async () => {
    const prepared = await new FoundryOpenAITransport({
      resource: 'my-resource',
      accessToken: 'eyJ.static',
    }).prepare(POST);

    expect(prepared.headers?.authorization).toBe('Bearer eyJ.static');
    expect(prepared.headers?.['api-key']).toBeUndefined();
  });

  it('mints from a service principal for the Azure OpenAI scope, then calls the resource', async () => {
    // One fetchImpl sees both round trips, in order: the token request first,
    // then the chat call carrying the minted token.
    const fetchImpl = vi.fn(async (url: string, _init?: Init) =>
      url.includes('login.microsoftonline.com')
        ? new Response(JSON.stringify(tokenOk), { status: 200 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const transport = new FoundryOpenAITransport({
      resource: 'my-resource',
      credentials: { tenantId: 'tenant', clientId: 'client', clientSecret: 'secret' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await transport.send(POST);
    await transport.send(POST);

    // Three calls, not four: the token is cached across requests.
    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
      'https://login.microsoftonline.com/tenant/oauth2/v2.0/token',
      'https://my-resource.services.ai.azure.com/openai/v1/chat/completions',
      'https://my-resource.services.ai.azure.com/openai/v1/chat/completions',
    ]);
    const form = new URLSearchParams(fetchImpl.mock.calls[0]?.[1]?.body ?? '');
    // The Foundry audience, as on the Claude door: what Microsoft's v1 samples use.
    expect(form.get('scope')).toBe('https://ai.azure.com/.default');
    expect(fetchImpl.mock.calls[1]?.[1]?.headers.authorization).toBe('Bearer eyJ.entra');
    expect(fetchImpl.mock.calls[1]?.[1]?.headers['api-key']).toBeUndefined();
  });

  it('lets the scope be overridden for a different audience', async () => {
    const fetchImpl = vi.fn(async (..._args: FetchArgs) =>
      new Response(JSON.stringify(tokenOk), { status: 200 }),
    );
    await new FoundryOpenAITransport({
      resource: 'my-resource',
      credentials: { tenantId: 't', clientId: 'c', clientSecret: 's' },
      scope: 'https://cognitiveservices.azure.com/.default',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).prepare(POST);

    const form = new URLSearchParams(fetchImpl.mock.calls[0]?.[1]?.body ?? '');
    expect(form.get('scope')).toBe('https://cognitiveservices.azure.com/.default');
  });

  it('still drops any credential the client sent, in bearer mode too', async () => {
    const prepared = await new FoundryOpenAITransport({
      resource: 'my-resource',
      accessToken: 'ours',
    }).prepare({
      ...POST,
      headers: { ...POST.headers, Authorization: 'Bearer theirs', 'Api-Key': 'theirs' },
    });

    expect(prepared.headers?.authorization).toBe('Bearer ours');
    expect(prepared.headers?.['api-key']).toBeUndefined();
  });

  it('refuses a key and an Entra credential together', () => {
    for (const entra of [
      { accessToken: 'tok' },
      { getAccessToken: async () => 'tok' },
      { credentials: { tenantId: 't', clientId: 'c', clientSecret: 's' } },
    ]) {
      try {
        new FoundryOpenAITransport({ ...config, ...entra });
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (isHelixError(err)) {
          expect(err.category).toBe('invalid_request');
          expect(err.provider).toBe('foundry');
          expect(err.message).toContain('not both');
        }
      }
    }
  });

  it('treats no credential at all as the managed identity path, not a missing key', async () => {
    // Nothing configured is a valid choice on Azure compute. Off it, the auth
    // error surfaces at request time — never at construction, and never as a
    // call to the resource.
    const fetchImpl = vi.fn(async (..._args: FetchArgs) => {
      throw new DOMException('timeout', 'TimeoutError');
    });
    const transport = new FoundryOpenAITransport({
      resource: 'my-resource',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(transport.send(POST)).rejects.toSatisfy(
      (err: unknown) => isHelixError(err) && err.category === 'auth_error' && err.provider === 'azure',
    );
    expect(fetchImpl.mock.calls.every((c) => !c[0].includes('services.ai.azure.com'))).toBe(true);
  });
});
