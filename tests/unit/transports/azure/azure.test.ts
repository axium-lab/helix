import { describe, it, expect, vi } from 'vitest';
import { AzureTransport } from '../../../../src/transports/azure/azure.js';
import { Helix } from '../../../../src/sdk/index.js';
import { openaiDialect } from '../../../../src/dialects/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';

type Init = { method: string; headers: Record<string, string>; body?: string };
type FetchArgs = [url: string, init?: Init];

const okFetch = (body: unknown = { ok: true }) =>
  vi.fn(
    async (..._args: FetchArgs) =>
      new Response(JSON.stringify(body), { status: 200 }),
  );

const config = {
  apiKey: 'azure-key',
  baseUrl: 'https://my-resource.openai.azure.com',
  apiVersion: '2024-10-01-preview',
};

/**
 * Azure is the proof that the transport axis was worth splitting.
 *
 * Not a line of translation was written for it: it answers `openai`, reuses that
 * dialect wholesale, and differs only in address, auth and URL layout.
 */

describe('AzureTransport — same dialect, different address', () => {
  it('speaks the openai dialect', () => {
    const transport = new AzureTransport(config);
    expect(transport.dialect).toBe('openai');
    expect(transport.dialect).toBe(openaiDialect.name);
  });

  it('authenticates with api-key, not a bearer token', async () => {
    const prepared = await new AzureTransport(config).prepare({
      method: 'POST',
      path: '/v1/chat/completions',
      body: { model: 'my-deployment' },
    });

    expect(prepared.headers?.['api-key']).toBe('azure-key');
    expect(prepared.headers?.authorization).toBeUndefined();
  });

  it('rewrites the chat path into Azure’s deployment layout', async () => {
    const fetchImpl = okFetch();
    await new AzureTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({
      method: 'POST',
      path: '/v1/chat/completions',
      body: { model: 'gpt4o-prod' },
    });

    const url = fetchImpl.mock.calls[0]?.[0] ?? '';
    expect(url).toContain(
      '/openai/deployments/gpt4o-prod/chat/completions',
    );
    expect(url).toContain('api-version=2024-10-01-preview');
    // No `/v1` on Azure: the version is a query parameter.
    expect(url).not.toContain('/v1/');
  });

  it('leaves the responses surface without a deployment in the path', async () => {
    // Azure's responses API takes the model in the body, like OpenAI proper.
    const fetchImpl = okFetch();
    await new AzureTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({
      method: 'POST',
      path: '/v1/responses',
      body: { model: 'gpt4o-prod' },
    });

    const url = fetchImpl.mock.calls[0]?.[0] ?? '';
    expect(url).toContain('/openai/responses');
    expect(url).not.toContain('/deployments/');
  });

  it('tolerates a trailing slash in the resource URL', async () => {
    const fetchImpl = okFetch();
    await new AzureTransport({
      ...config,
      baseUrl: 'https://my-resource.openai.azure.com/',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({
      method: 'POST',
      path: '/v1/chat/completions',
      body: { model: 'd' },
    });

    expect(fetchImpl.mock.calls[0]?.[0]).not.toContain('.com//');
  });
});

describe('AzureTransport — the deployment', () => {
  it('takes it from the body when not configured', async () => {
    // The documented exception: on Azure the deployment is chosen per request and
    // lives in `body.model`, because that is where the dialect put it.
    const fetchImpl = okFetch();
    await new AzureTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({
      method: 'POST',
      path: '/v1/chat/completions',
      body: { model: 'from-body' },
    });

    expect(fetchImpl.mock.calls[0]?.[0]).toContain('/deployments/from-body/');
  });

  it('prefers the configured deployment and never reads the body', async () => {
    // Configuring it restores the invariant that a transport does not inspect
    // payloads.
    const fetchImpl = okFetch();
    await new AzureTransport({
      ...config,
      deployment: 'pinned',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({
      method: 'POST',
      path: '/v1/chat/completions',
      body: { model: 'ignored' },
    });

    expect(fetchImpl.mock.calls[0]?.[0]).toContain('/deployments/pinned/');
    expect(fetchImpl.mock.calls[0]?.[0]).not.toContain('ignored');
  });

  it('leaves it empty rather than inventing one', async () => {
    // Azure then answers 404 naming the missing deployment, which is a better
    // clue than a fabricated name.
    const fetchImpl = okFetch();
    await new AzureTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({ method: 'POST', path: '/v1/chat/completions', body: {} });

    expect(fetchImpl.mock.calls[0]?.[0]).toContain('/deployments//chat');
  });
});

describe('AzureTransport — the hardcoded api-version (ADR-0004)', () => {
  it('pins model listing to an old version', async () => {
    // Carried over from v0.1: `/openai/deployments` returns 404 on newer
    // api-versions even when they are valid for inference.
    const fetchImpl = okFetch();
    await new AzureTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({ method: 'GET', path: '/v1/models' });

    const url = fetchImpl.mock.calls[0]?.[0] ?? '';
    expect(url).toContain('/openai/deployments');
    expect(url).toContain('api-version=2023-03-15-preview');
    // Deliberately not the configured version.
    expect(url).not.toContain('2024-10-01-preview');
  });

  it('uses the configured version for inference', async () => {
    const fetchImpl = okFetch();
    const transport = new AzureTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await transport.send({
      method: 'POST',
      path: '/v1/chat/completions',
      body: { model: 'd' },
    });
    expect(fetchImpl.mock.calls[0]?.[0]).toContain(
      'api-version=2024-10-01-preview',
    );
  });

  it('maps a single model lookup onto a deployment lookup', async () => {
    const fetchImpl = okFetch();
    await new AzureTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({ method: 'GET', path: '/v1/models/gpt4o-prod' });

    expect(fetchImpl.mock.calls[0]?.[0]).toContain(
      '/openai/deployments/gpt4o-prod',
    );
  });
});

describe('AzureTransport — zero translation code', () => {
  it('runs a full generation through the unmodified openai dialect', async () => {
    // The payoff: Azure needed no dialect, no mapper, no fixtures of its own.
    const fetchImpl = okFetch(loadFixture('openai', 'simple.response.json'));
    const helix = new Helix({
      transport: new AzureTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    const res = await helix.responses.create({
      model: 'gpt4o-prod',
      instructions: 'Be concise.',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
    });

    expect(helix.dialect).toBe(openaiDialect);
    expect(res.output_text).toBe('Echo: Say hello in 3 words.');
    expect(res.metadata.provider).toBe('openai');

    // The body that went out is plain OpenAI, untouched by the transport.
    const sent = JSON.parse(fetchImpl.mock.calls[0]?.[1]?.body ?? '{}');
    expect(sent.messages[0]).toEqual({ role: 'system', content: 'Be concise.' });
    expect(sent.model).toBe('gpt4o-prod');
  });

  it('decodes a deployments listing with the openai model decoder', async () => {
    // Azure's `/openai/deployments` answers `{ data: [{ id, ... }] }`, which is
    // shaped like `/v1/models` — so the existing decoder reads it unchanged.
    const fetchImpl = okFetch({
      data: [
        { id: 'gpt4o-prod', model: 'gpt-4o', owner: 'organization', status: 'succeeded' },
        { id: 'embed-prod', model: 'text-embedding-3-small', owner: 'organization' },
      ],
    });

    const models = await new Helix({
      transport: new AzureTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    }).models.list();

    // The ids are deployment names, which is what a caller must pass as `model`.
    expect(models.map((m) => m.id)).toEqual(['gpt4o-prod', 'embed-prod']);
    expect(models[0]?.object).toBe('model');
  });

  it('streams through the same dialect', async () => {
    const sse =
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt4o-prod",' +
      '"choices":[{"index":0,"delta":{"content":"azure"},"finish_reason":null}]}\n\n' +
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n';

    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sse));
              controller.close();
            },
          }),
          { status: 200 },
        ),
    );

    const helix = new Helix({
      transport: new AzureTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    const events = [];
    for await (const event of helix.responses.stream({
      model: 'gpt4o-prod',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    })) {
      events.push(event);
    }

    const done = events[events.length - 1];
    expect(done?.type).toBe('response.done');
    if (done?.type !== 'response.done') return;
    expect(done.response.output_text).toBe('azure');

    // Streaming still lands on the deployment path, with auth applied.
    expect(fetchImpl.mock.calls[0]?.[0]).toContain('/deployments/gpt4o-prod/');
    expect(fetchImpl.mock.calls[0]?.[1]?.headers['api-key']).toBe('azure-key');
  });

  describe('files', () => {
    // v0.1 reached Azure's Files API through the `AzureOpenAI` SDK, which built
    // `/openai/files?api-version=…` on its own. The zero-dependency transport has
    // to do that rewrite itself, or `files.*` silently lands on `/v1/files` → 404.
    const transportWith = (fetchImpl: ReturnType<typeof okFetch>) =>
      new AzureTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });

    it('rewrites the upload path under /openai with the inference api-version', async () => {
      const fetchImpl = okFetch();
      await transportWith(fetchImpl).send({
        method: 'POST',
        path: '/v1/files',
        body: {},
      });

      const url = fetchImpl.mock.calls[0]?.[0] ?? '';
      expect(url).toContain('/openai/files?');
      expect(url).toContain('api-version=2024-10-01-preview');
      expect(url).not.toContain('/v1/');
      expect(url).not.toContain('/deployments/');
    });

    it('rewrites per-file paths and keeps the method', async () => {
      const fetchImpl = okFetch();
      await transportWith(fetchImpl).send({
        method: 'DELETE',
        path: '/v1/files/file-abc',
      });

      expect(fetchImpl.mock.calls[0]?.[0]).toContain('/openai/files/file-abc?');
      expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe('DELETE');
    });

    it('lists files end-to-end through the openai dialect', async () => {
      const fetchImpl = okFetch({
        object: 'list',
        data: [
          {
            id: 'file-abc',
            object: 'file',
            bytes: 12,
            created_at: 1,
            filename: 'h.pdf',
            purpose: 'user_data',
          },
        ],
      });

      const files = await new Helix({ transport: transportWith(fetchImpl) }).files.list();

      expect(files.map((f) => f.id)).toEqual(['file-abc']);
      expect(fetchImpl.mock.calls[0]?.[0]).toContain('/openai/files?');
      expect(fetchImpl.mock.calls[0]?.[1]?.headers['api-key']).toBe('azure-key');
    });
  });
});

describe('AzureTransport — Microsoft Entra ID', () => {
  const CHAT = {
    method: 'POST' as const,
    path: '/v1/chat/completions',
    body: { model: 'my-deployment' },
  };

  it('sends a bearer token instead of api-key when no key is configured', async () => {
    const prepared = await new AzureTransport({
      baseUrl: config.baseUrl,
      apiVersion: config.apiVersion,
      accessToken: 'eyJ.static',
    }).prepare(CHAT);

    expect(prepared.headers?.authorization).toBe('Bearer eyJ.static');
    expect(prepared.headers?.['api-key']).toBeUndefined();
    expect(prepared.query?.['api-version']).toBe(config.apiVersion);
  });

  it('mints for the Cognitive Services scope, not the Foundry one', async () => {
    const fetchImpl = vi.fn(async (url: string, _init?: Init) =>
      url.includes('login.microsoftonline.com')
        ? new Response(JSON.stringify({ access_token: 'eyJ.entra', expires_in: 3599 }), { status: 200 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    await new AzureTransport({
      baseUrl: config.baseUrl,
      apiVersion: config.apiVersion,
      credentials: { tenantId: 'tenant', clientId: 'client', clientSecret: 'secret' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(CHAT);

    const form = new URLSearchParams(fetchImpl.mock.calls[0]?.[1]?.body ?? '');
    expect(form.get('scope')).toBe('https://cognitiveservices.azure.com/.default');
    expect(fetchImpl.mock.calls[1]?.[0]).toContain('/openai/deployments/my-deployment/chat/completions');
    expect(fetchImpl.mock.calls[1]?.[1]?.headers.authorization).toBe('Bearer eyJ.entra');
    expect(fetchImpl.mock.calls[1]?.[1]?.headers['api-key']).toBeUndefined();
  });

  it('never forwards a credential that arrived on the envelope', async () => {
    // New with Entra support, and closing a gap that predates it: in key mode a
    // client's `Authorization` used to travel on to the resource untouched.
    const prepared = await new AzureTransport(config).prepare({
      ...CHAT,
      headers: { Authorization: 'Bearer theirs', 'Api-Key': 'theirs', 'X-Api-Key': 'theirs' },
    });

    expect(prepared.headers?.['api-key']).toBe('azure-key');
    expect(prepared.headers?.authorization).toBeUndefined();
    expect(prepared.headers?.['x-api-key']).toBeUndefined();
  });

  it('refuses a key and an Entra credential together', () => {
    expect(() => new AzureTransport({ ...config, accessToken: 'tok' })).toThrow(/not both/);
  });
});
