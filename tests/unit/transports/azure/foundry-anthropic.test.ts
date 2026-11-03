import { describe, it, expect, vi } from 'vitest';
import { FoundryAnthropicTransport } from '../../../../src/transports/azure/foundry-anthropic.js';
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

/** What the dialect hands over: path, version header, JSON body. */
const POST: WireRequest = {
  method: 'POST',
  path: '/v1/messages',
  headers: { 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
  body: { model: 'my-claude-deployment', max_tokens: 1, messages: [] },
};

const config = { apiKey: 'azure-key', resource: 'my-resource' };

/**
 * Claude in Microsoft Foundry: the `anthropic` dialect behind an Azure address.
 *
 * Like `AzureTransport` for OpenAI, not a line of translation was written for
 * it. Unlike `AzureTransport`, it reads no body: Foundry takes the deployment
 * name from `model`, where the dialect already put it.
 */

describe('FoundryAnthropicTransport — same dialect, different address', () => {
  it('speaks the anthropic dialect', () => {
    const transport = new FoundryAnthropicTransport(config);
    expect(transport.dialect).toBe('anthropic');
    expect(transports.foundryAnthropic(config)).toBeInstanceOf(FoundryAnthropicTransport);
  });

  it('reports what the door does not serve: models never, files per hosting', () => {
    // Microsoft documents no Models API on Foundry, and no Files API on
    // deployments hosted on Azure — which is the default hosting option.
    expect(new FoundryAnthropicTransport(config).capabilities).toEqual({
      streaming: true,
      files: false,
      models: false,
      tools: true,
      responseState: false,
    });
    expect(
      new FoundryAnthropicTransport({ ...config, hosting: 'anthropic' }).capabilities.files,
    ).toBe(true);
  });

  it('authenticates with x-api-key, not a bearer token', async () => {
    const prepared = await new FoundryAnthropicTransport(config).prepare(POST);

    expect(prepared.headers).toEqual({
      'x-api-key': 'azure-key',
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    });
    expect(prepared.headers?.authorization).toBeUndefined();
    // A transport carries the envelope; it does not read the letter.
    expect(prepared.body).toEqual(POST.body);
  });

  it('never forwards a credential that arrived on the envelope', async () => {
    // A proxied client may have sent its own key in any of the three headers
    // this door or Anthropic's accept; the resource gets ours only.
    const prepared = await new FoundryAnthropicTransport(config).prepare({
      ...POST,
      headers: {
        ...POST.headers,
        'X-Api-Key': 'theirs',
        'Api-Key': 'theirs',
        Authorization: 'Bearer theirs',
      },
    });
    expect(prepared.headers?.['x-api-key']).toBe('azure-key');
    expect(prepared.headers?.['api-key']).toBeUndefined();
    expect(prepared.headers?.authorization).toBeUndefined();
  });

  it('overrides the version and adds betas only when configured', async () => {
    const prepared = await new FoundryAnthropicTransport({
      ...config,
      apiVersion: '2026-10-21',
      betas: ['files-api-2025-04-14'],
    }).prepare(POST);
    expect(prepared.headers?.['anthropic-version']).toBe('2026-10-21');
    expect(prepared.headers?.['anthropic-beta']).toBe('files-api-2025-04-14');

    const bare = await new FoundryAnthropicTransport({ ...config, betas: [] }).prepare(POST);
    expect(bare.headers?.['anthropic-beta']).toBeUndefined();
  });

  it('prefixes every path with /anthropic and keeps the version segment', async () => {
    const fetchImpl = okFetch();
    // Hosted on Anthropic, so the files route is allowed through.
    const transport = new FoundryAnthropicTransport({
      ...config,
      hosting: 'anthropic',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await transport.send(POST);
    await transport.send({ method: 'GET', path: '/v1/models' });
    await transport.send({ method: 'GET', path: '/v1/files/file_1' });

    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
      'https://my-resource.services.ai.azure.com/anthropic/v1/messages',
      'https://my-resource.services.ai.azure.com/anthropic/v1/models',
      'https://my-resource.services.ai.azure.com/anthropic/v1/files/file_1',
    ]);
    // No api-version on this door: the version travels as a header.
    expect(fetchImpl.mock.calls[0]?.[0]).not.toContain('api-version');
  });

  it('asks for an event stream when streaming', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('event: ping\ndata: {}\n\n'));
              controller.close();
            },
          }),
          { status: 200 },
        ),
    );
    const chunks: string[] = [];
    for await (const chunk of new FoundryAnthropicTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).sendStream(POST)) {
      chunks.push(new TextDecoder().decode(chunk));
    }
    expect(chunks.join('')).toContain('event: ping');
    expect(fetchImpl.mock.calls[0]?.[1]?.headers.accept).toBe('text/event-stream');
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://my-resource.services.ai.azure.com/anthropic/v1/messages',
    );
  });

  it('returns an error status as data rather than throwing', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response('{"type":"error","error":{"type":"authentication_error","message":"bad"}}', {
          status: 401,
        }),
    );
    const res = await new FoundryAnthropicTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(POST);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ type: 'error' });
  });

  it('names the endpoint in a connection error', async () => {
    const fetchImpl = vi.fn(async (..._args: FetchArgs) => {
      throw new TypeError('fetch failed');
    });
    await expect(
      new FoundryAnthropicTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }).send(POST),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isHelixError(err) && err.category === 'connection_error' && err.provider === 'foundry',
    );
  });
});

describe('FoundryAnthropicTransport — the origin', () => {
  const urlOf = async (cfg: ConstructorParameters<typeof FoundryAnthropicTransport>[0]) => {
    const fetchImpl = okFetch();
    await new FoundryAnthropicTransport({
      ...cfg,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(POST);
    return fetchImpl.mock.calls[0]?.[0] ?? '';
  };

  it('builds the host from the resource name', async () => {
    expect(await urlOf({ apiKey: 'k', resource: 'acme-prod' })).toBe(
      'https://acme-prod.services.ai.azure.com/anthropic/v1/messages',
    );
  });

  it('accepts a base URL instead, with or without the prefix the SDK documents', async () => {
    const expected = 'https://acme.services.ai.azure.com/anthropic/v1/messages';
    expect(await urlOf({ apiKey: 'k', baseUrl: 'https://acme.services.ai.azure.com' })).toBe(expected);
    expect(await urlOf({ apiKey: 'k', baseUrl: 'https://acme.services.ai.azure.com/' })).toBe(expected);
    // The form Anthropic's Foundry SDK takes as `base_url`.
    expect(await urlOf({ apiKey: 'k', baseUrl: 'https://acme.services.ai.azure.com/anthropic/' })).toBe(expected);
    // And the form a portal "Target URI" shows.
    expect(await urlOf({ apiKey: 'k', baseUrl: 'https://acme.services.ai.azure.com/anthropic/v1' })).toBe(expected);
  });

  it('lets a mock root stand in for the resource', async () => {
    // llm-mock serves /anthropic/v1 at its root — the prefix this transport adds.
    expect(await urlOf({ apiKey: 'k', baseUrl: 'https://mock.example' })).toBe(
      'https://mock.example/anthropic/v1/messages',
    );
  });

  it('refuses both, neither, or a resource that is not a bare name', () => {
    const invalid = (cfg: ConstructorParameters<typeof FoundryAnthropicTransport>[0]) => {
      try {
        new FoundryAnthropicTransport(cfg);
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

describe('FoundryAnthropicTransport — zero translation code', () => {
  it('runs a full generation through the unmodified anthropic dialect', async () => {
    // The payoff: Foundry needed no dialect, no mapper, no fixtures of its own.
    const fetchImpl = okFetch(loadFixture('anthropic', 'simple.response.json'));
    const helix = new Helix({
      transport: new FoundryAnthropicTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    const res = await helix.responses.create({
      model: 'my-claude-deployment',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    });

    expect(res.object).toBe('response');
    expect(res.output_text.length).toBeGreaterThan(0);
    expect(res.metadata.provider).toBe('anthropic');

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('https://my-resource.services.ai.azure.com/anthropic/v1/messages');
    expect(init?.headers['x-api-key']).toBe('azure-key');
    // The deployment name travels in the body, untouched.
    expect(JSON.parse(init?.body ?? '{}')).toMatchObject({ model: 'my-claude-deployment' });
  });

  it('refuses a file upload on a deployment hosted on Azure before any bytes leave', async () => {
    const fetchImpl = okFetch();
    const helix = new Helix({
      transport: new FoundryAnthropicTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });
    expect(helix.capabilities.files).toBe(false);
    await expect(
      helix.files.create({ file: new Uint8Array([1]), filename: 'a.txt', purpose: 'user_data' }),
    ).rejects.toSatisfy((err: unknown) => isHelixError(err));
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('FoundryAnthropicTransport — Microsoft Entra ID', () => {
  const tokenOk = { access_token: 'eyJ.entra', expires_in: 3599 };

  it('sends a bearer token instead of x-api-key when no key is configured', async () => {
    const prepared = await new FoundryAnthropicTransport({
      resource: 'my-resource',
      accessToken: 'eyJ.static',
    }).prepare(POST);

    expect(prepared.headers?.authorization).toBe('Bearer eyJ.static');
    expect(prepared.headers?.['x-api-key']).toBeUndefined();
    expect(prepared.headers?.['anthropic-version']).toBe('2023-06-01');
  });

  it('mints from a service principal for the Foundry scope, then calls the resource', async () => {
    // One fetchImpl sees both round trips, in order: the token request first,
    // then the Messages call carrying the minted token.
    const fetchImpl = vi.fn(async (url: string, _init?: Init) =>
      url.includes('login.microsoftonline.com')
        ? new Response(JSON.stringify(tokenOk), { status: 200 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const transport = new FoundryAnthropicTransport({
      resource: 'my-resource',
      credentials: { tenantId: 'tenant', clientId: 'client', clientSecret: 'secret' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await transport.send(POST);
    await transport.send(POST);

    // Three calls, not four: the token is cached across requests.
    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
      'https://login.microsoftonline.com/tenant/oauth2/v2.0/token',
      'https://my-resource.services.ai.azure.com/anthropic/v1/messages',
      'https://my-resource.services.ai.azure.com/anthropic/v1/messages',
    ]);
    const form = new URLSearchParams(fetchImpl.mock.calls[0]?.[1]?.body ?? '');
    expect(form.get('scope')).toBe('https://ai.azure.com/.default');
    expect(fetchImpl.mock.calls[1]?.[1]?.headers.authorization).toBe('Bearer eyJ.entra');
    expect(fetchImpl.mock.calls[1]?.[1]?.headers['x-api-key']).toBeUndefined();
  });

  it('lets the scope be overridden for a different audience', async () => {
    const fetchImpl = vi.fn(async (..._args: FetchArgs) =>
      new Response(JSON.stringify(tokenOk), { status: 200 }),
    );
    await new FoundryAnthropicTransport({
      resource: 'my-resource',
      credentials: { tenantId: 't', clientId: 'c', clientSecret: 's' },
      scope: 'https://cognitiveservices.azure.com/.default',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).prepare(POST);

    const form = new URLSearchParams(fetchImpl.mock.calls[0]?.[1]?.body ?? '');
    expect(form.get('scope')).toBe('https://cognitiveservices.azure.com/.default');
  });

  it('still drops any credential the client sent, in bearer mode too', async () => {
    const prepared = await new FoundryAnthropicTransport({
      resource: 'my-resource',
      accessToken: 'ours',
    }).prepare({
      ...POST,
      headers: { ...POST.headers, Authorization: 'Bearer theirs', 'X-Api-Key': 'theirs' },
    });

    expect(prepared.headers?.authorization).toBe('Bearer ours');
    expect(prepared.headers?.['x-api-key']).toBeUndefined();
  });

  it('refuses a key and an Entra credential together', () => {
    for (const entra of [
      { accessToken: 'tok' },
      { getAccessToken: async () => 'tok' },
      { credentials: { tenantId: 't', clientId: 'c', clientSecret: 's' } },
    ]) {
      try {
        new FoundryAnthropicTransport({ ...config, ...entra });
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
    const transport = new FoundryAnthropicTransport({
      resource: 'my-resource',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(transport.send(POST)).rejects.toSatisfy(
      (err: unknown) => isHelixError(err) && err.category === 'auth_error' && err.provider === 'azure',
    );
    expect(fetchImpl.mock.calls.every((c) => !c[0].includes('services.ai.azure.com'))).toBe(true);
  });
});
