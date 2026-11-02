import { describe, it, expect, vi } from 'vitest';
import { GeminiEnterpriseTransport } from '../../../../src/transports/google/enterprise.js';
import { Helix } from '../../../../src/sdk/index.js';
import { geminiDialect } from '../../../../src/dialects/index.js';
import { isHelixError } from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';
import { sseFixture } from '../../../helpers/sse-fixture.js';

type Init = { method: string; headers: Record<string, string>; body?: string };
type FetchArgs = [url: string, init?: Init];

const okFetch = (body: unknown = { ok: true }) =>
  vi.fn(
    async (..._args: FetchArgs) =>
      new Response(JSON.stringify(body), { status: 200 }),
  );

const config = {
  projectId: 'my-project',
  location: 'us-central1',
  accessToken: 'ya29.test',
};

/**
 * Gemini Enterprise is the second proof of the axis split, and a cleaner one than Azure.
 *
 * Azure had to reach into `body.model` to build its URL. Gemini Enterprise does not, because
 * the gemini dialect already puts the model in the path — so it rewrites paths
 * without reading a single body, which is the outcome `transport.ts` asked for
 * when it warned against collecting a third exception.
 */

describe('GeminiEnterpriseTransport — same dialect, different address', () => {
  it('speaks the gemini dialect', () => {
    const transport = new GeminiEnterpriseTransport(config);
    expect(transport.dialect).toBe('gemini');
    expect(transport.dialect).toBe(geminiDialect.name);
  });

  it('addresses the region named in the config', async () => {
    const fetchImpl = okFetch();
    await new GeminiEnterpriseTransport({
      ...config,
      location: 'europe-west4',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({ method: 'GET', path: '/v1beta/models' });

    expect(fetchImpl.mock.calls[0]?.[0]).toContain(
      'https://europe-west4-aiplatform.googleapis.com/',
    );
  });

  it('drops the host prefix for `global` but keeps its path segment', async () => {
    // Two independent rules. Collapsing them is the obvious bug, which is why
    // they are asserted together. Asserted on an inference route, since the model
    // catalogue carries no location at all.
    const fetchImpl = okFetch();
    await new GeminiEnterpriseTransport({
      ...config,
      location: 'global',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({
      method: 'POST',
      path: '/v1beta/models/gemini-3.6-flash:generateContent',
      body: {},
    });

    const url = fetchImpl.mock.calls[0]?.[0] ?? '';
    expect(url).toContain('https://aiplatform.googleapis.com/');
    expect(url).not.toContain('global-aiplatform');
    expect(url).toContain('/locations/global/');
  });

  it('gives a multi-region its own host shape, path segment intact', async () => {
    // `eu` is neither a region nor `global`: the location becomes a label of its
    // own on another domain. Getting this wrong is invisible without the
    // negative assertion — `eu-aiplatform.googleapis.com` resolves too, and
    // answers an HTML 404 from a front end that serves no Vertex.
    const fetchImpl = okFetch();
    await new GeminiEnterpriseTransport({
      ...config,
      location: 'eu',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({
      method: 'POST',
      path: '/v1beta/models/gemini-3.6-flash:generateContent',
      body: {},
    });

    const url = fetchImpl.mock.calls[0]?.[0] ?? '';
    expect(url).toContain('https://aiplatform.eu.rep.googleapis.com/');
    expect(url).not.toContain('eu-aiplatform');
    expect(url).toContain('/locations/eu/');
  });

  it('lets an explicit baseUrl win, which is how the mock is reached', async () => {
    const fetchImpl = okFetch();
    await new GeminiEnterpriseTransport({
      ...config,
      baseUrl: 'https://api.llm-mock.dev/gemini-enterprise',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({
      method: 'POST',
      path: '/v1beta/models/gemini-3.6-flash:generateContent',
      body: {},
    });

    expect(fetchImpl.mock.calls[0]?.[0]).toContain(
      'https://api.llm-mock.dev/gemini-enterprise/v1/projects/',
    );
  });

  it('tolerates a trailing slash in the base URL', async () => {
    const fetchImpl = okFetch();
    await new GeminiEnterpriseTransport({
      ...config,
      baseUrl: 'https://api.llm-mock.dev/gemini-enterprise/',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({ method: 'GET', path: '/v1beta/models' });

    expect(fetchImpl.mock.calls[0]?.[0]).not.toContain('enterprise//');
  });

  it('reports what this endpoint actually serves', () => {
    // No Interactions surface, and no files without a bucket.
    expect(new GeminiEnterpriseTransport(config).capabilities).toEqual({
      streaming: true,
      files: false,
      models: true,
      tools: true,
      responseState: false,
    });
  });

  it('reports files once a bucket is configured', () => {
    expect(
      new GeminiEnterpriseTransport({ ...config, bucketUri: 'gs://my-bucket' }).capabilities
        .files,
    ).toBe(true);
  });
});

describe('GeminiEnterpriseTransport — path rewriting', () => {
  const send = async (path: string, body?: unknown, extra = {}) => {
    const fetchImpl = okFetch();
    await new GeminiEnterpriseTransport({
      ...config,
      ...extra,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({
      method: path.includes(':') ? 'POST' : 'GET',
      path,
      ...(body !== undefined && { body }),
    });
    return fetchImpl.mock.calls[0]?.[0] ?? '';
  };

  it('rewrites generation onto the publisher layout', async () => {
    const url = await send('/v1beta/models/gemini-3.6-flash:generateContent', {});
    expect(url).toContain(
      '/v1/projects/my-project/locations/us-central1' +
        '/publishers/google/models/gemini-3.6-flash:generateContent',
    );
    // Gemini Enterprise has its own version; the dialect's `v1beta` does not survive.
    expect(url).not.toContain('v1beta');
  });

  it('preserves the streaming verb and its ?alt=sse', async () => {
    // Without `alt=sse` Google answers with one JSON array instead of a stream,
    // which is a completely different thing to parse.
    const fetchImpl = okFetch();
    await new GeminiEnterpriseTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({
      method: 'POST',
      path: '/v1beta/models/gemini-3.6-flash:streamGenerateContent',
      query: { alt: 'sse' },
      body: {},
    });

    const url = fetchImpl.mock.calls[0]?.[0] ?? '';
    expect(url).toContain(':streamGenerateContent');
    expect(url).toContain('alt=sse');
  });

  it('carries an unknown custom verb through untouched', async () => {
    // Rewriting by matching known verb names would silently drop any verb added
    // later — `:countTokens`, `:embedContent`.
    expect(await send('/v1beta/models/gemini-3.6-flash:countTokens', {})).toContain(
      '/models/gemini-3.6-flash:countTokens',
    );
  });

  it('addresses the model catalogue globally, on its pinned version', async () => {
    // Inference is billed to a project in a region; the catalogue is global.
    // Verified live: the project-qualified catalogue 404s on both versions, and
    // listing works only on v1beta1.
    const list = await send('/v1beta/models');
    expect(list).toContain('/v1beta1/publishers/google/models');
    expect(list).not.toContain('/projects/');
    expect(list).not.toContain('/locations/');

    const get = await send('/v1beta/models/gemini-3.6-flash');
    expect(get).toContain('/v1beta1/publishers/google/models/gemini-3.6-flash');
    expect(get).not.toContain('/projects/');
  });

  it('tells a catalogue lookup from an inference call by the :verb', async () => {
    // The same `/models/{m}` prefix means two different things depending on
    // whether a custom method follows, which is Google's own distinction between
    // a resource and an operation.
    expect(await send('/v1beta/models/gemini-3.6-flash')).not.toContain(
      '/projects/',
    );
    expect(
      await send('/v1beta/models/gemini-3.6-flash:generateContent', {}),
    ).toContain('/projects/my-project/locations/us-central1/');
  });

  it('honours a publisher other than google, on both kinds of route', async () => {
    // Model Garden serves `publishers/meta/models/llama-…`.
    expect(await send('/v1beta/models', undefined, { publisher: 'meta' })).toContain(
      '/publishers/meta/models',
    );
    expect(
      await send('/v1beta/models/llama:generateContent', {}, { publisher: 'meta' }),
    ).toContain('/publishers/meta/models/llama:generateContent');
  });

  it('honours a pinned apiVersion for inference, leaving the catalogue alone', async () => {
    // The catalogue has its own version and must not follow the configured one,
    // exactly as Azure's deployment listing does not follow `apiVersion`.
    expect(
      await send('/v1beta/models/m:generateContent', {}, { apiVersion: 'v1beta1' }),
    ).toContain('/v1beta1/projects/');
    expect(await send('/v1beta/models', undefined, { apiVersion: 'v1' })).toContain(
      '/v1beta1/publishers/',
    );
  });

  it('never reads the request body', async () => {
    // The whole point of this file. Azure has to parse `body.model` to find its
    // deployment; Gemini Enterprise needs nothing, because the dialect already put the model
    // in the path. An empty body must not change the URL by one character.
    const withModel = await send(
      '/v1beta/models/gemini-3.6-flash:generateContent',
      { model: 'something-else', contents: [] },
    );
    const withoutModel = await send(
      '/v1beta/models/gemini-3.6-flash:generateContent',
      {},
    );

    expect(withModel).toBe(withoutModel);
    expect(withModel).toContain('/models/gemini-3.6-flash:generateContent');
    expect(withModel).not.toContain('something-else');
  });

  it('leaves an unrecognised path alone rather than guessing', async () => {
    // Azure's rationale: a wrong rewrite produces a 404 that looks like a bug in
    // the caller's code, while an unrewritten path fails in a way that points at
    // the transport.
    expect(await send('/v1beta/tunedModels')).toContain('/v1beta/tunedModels');
  });
});

describe('GeminiEnterpriseTransport — what Gemini Enterprise does not serve', () => {
  it('refuses the Interactions surface with a message that says why', async () => {
    const transport = new GeminiEnterpriseTransport(config);

    await expect(
      transport.prepare({ method: 'GET', path: '/v1beta/interactions/abc' }),
    ).rejects.toSatisfy((err: unknown) => {
      if (!isHelixError(err)) return false;
      expect(err.category).toBe('invalid_request');
      expect(err.message).toContain('Interactions');
      expect(err.message).toContain('encodeOptions.surface');
      return true;
    });
  });

  it('refuses files without a bucket, naming both ways forward', async () => {
    const helix = new Helix({
      transport: new GeminiEnterpriseTransport({
        ...config,
        fetchImpl: okFetch() as unknown as typeof fetch,
      }),
    });

    await expect(
      helix.files.create({ file: new Uint8Array([1]), filename: 'a.txt' }),
    ).rejects.toSatisfy((err: unknown) => {
      if (!isHelixError(err)) return false;
      expect(err.category).toBe('invalid_request');
      // Configure a bucket, or skip uploads entirely.
      expect(err.message).toContain('bucketUri');
      expect(err.message).toContain('gs://');
      return true;
    });
  });
});

describe('GeminiEnterpriseTransport — authentication', () => {
  it('sends a bearer token, never an api key or a query parameter', async () => {
    // Unlike AI Studio, where this package deliberately chose the header over
    // `?key=`, Gemini Enterprise offers no choice at all.
    const prepared = await new GeminiEnterpriseTransport(config).prepare({
      method: 'GET',
      path: '/v1beta/models',
    });

    expect(prepared.headers?.authorization).toBe('Bearer ya29.test');
    expect(prepared.headers?.['x-goog-api-key']).toBeUndefined();
    expect(prepared.query?.key).toBeUndefined();
  });

  it('accepts a token callback', async () => {
    const prepared = await new GeminiEnterpriseTransport({
      projectId: 'p',
      location: 'us-central1',
      getAccessToken: async () => 'from-callback',
    }).prepare({ method: 'GET', path: '/v1beta/models' });

    expect(prepared.headers?.authorization).toBe('Bearer from-callback');
  });

  it('mints from a service account through the injected fetch', async () => {
    // The assertion that catches a forgotten `fetchImpl`: without threading it
    // into GoogleAuth this dies on the token call, not the API call, and
    // tests/setup/no-network.ts makes that fatal rather than mysterious.
    const fetchImpl = vi.fn(async (url: string, _init?: Init) =>
      url.includes('oauth2.googleapis.com')
        ? new Response(
            JSON.stringify({ access_token: 'ya29.minted', expires_in: 3600 }),
            { status: 200 },
          )
        : new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );

    await new GeminiEnterpriseTransport({
      projectId: 'p',
      location: 'us-central1',
      credentials: {
        client_email: 'sa@example.iam.gserviceaccount.com',
        private_key: await generatePem(),
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({ method: 'GET', path: '/v1beta/models' });

    expect(fetchImpl.mock.calls[0]?.[0]).toContain('oauth2.googleapis.com');
    const apiCall = fetchImpl.mock.calls[1];
    expect(apiCall?.[0]).toContain('aiplatform.googleapis.com');
    expect(apiCall?.[1]?.headers.authorization).toBe('Bearer ya29.minted');
  });

  it('mints once across several requests', async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes('oauth2.googleapis.com')
        ? new Response(
            JSON.stringify({ access_token: 'ya29.minted', expires_in: 3600 }),
            { status: 200 },
          )
        : new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );

    const transport = new GeminiEnterpriseTransport({
      projectId: 'p',
      location: 'us-central1',
      credentials: {
        client_email: 'sa@example.iam.gserviceaccount.com',
        private_key: await generatePem(),
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await transport.send({ method: 'GET', path: '/v1beta/models' });
    await transport.send({ method: 'GET', path: '/v1beta/models' });

    const tokenCalls = fetchImpl.mock.calls.filter(([url]) =>
      String(url).includes('oauth2'),
    );
    expect(tokenCalls.length).toBe(1);
  });
});

describe('GeminiEnterpriseTransport — zero translation code', () => {
  it('runs a full generation through the unmodified gemini dialect', async () => {
    // The payoff, and the second time it has been collected: Gemini Enterprise needed no
    // dialect, no mapper and no generation fixtures of its own, because it
    // answers byte-identically to AI Studio.
    const fetchImpl = okFetch(loadFixture('gemini', 'simple.response.json'));
    const helix = new Helix({
      transport: new GeminiEnterpriseTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    const res = await helix.responses.create({
      model: 'gemini-3.6-flash',
      instructions: 'Be concise.',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
    });

    expect(helix.dialect).toBe(geminiDialect);
    expect(res.output_text.length).toBeGreaterThan(0);
    expect(res.metadata.provider).toBe('gemini');

    // The body that went out is plain Gemini, untouched by the transport.
    const sent = JSON.parse(fetchImpl.mock.calls[0]?.[1]?.body ?? '{}');
    expect(sent.contents[0].parts[0].text).toBe('Hi');
    expect(sent.systemInstruction).toBeDefined();
    // And the model rode in the URL, never in the body.
    expect(sent.model).toBeUndefined();
    expect(fetchImpl.mock.calls[0]?.[0]).toContain(
      '/publishers/google/models/gemini-3.6-flash:generateContent',
    );
  });

  it('decodes a publisherModels listing with the gemini model decoder', async () => {
    const fetchImpl = okFetch(
      loadFixture('gemini', 'gemini-enterprise-models-list.response.json'),
    );

    const models = await new Helix({
      transport: new GeminiEnterpriseTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    }).models.list();

    expect(models[0]?.id).toBe('gemini-3.1-pro-preview');
    expect(models.every((m) => !m.id.includes('/'))).toBe(true);
    expect(models[0]?.object).toBe('model');
  });

  it('streams through the same dialect', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response(sseFixture('gemini', 'stream.sse.txt'), { status: 200 }),
    );

    const helix = new Helix({
      transport: new GeminiEnterpriseTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    const events = [];
    for await (const event of helix.responses.stream({
      model: 'gemini-3.6-flash',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    })) {
      events.push(event);
    }

    const done = events[events.length - 1];
    expect(done?.type).toBe('response.done');
    if (done?.type !== 'response.done') return;
    expect(done.response.output_text.length).toBeGreaterThan(0);

    // Streaming still lands on the publisher path, with auth applied.
    expect(fetchImpl.mock.calls[0]?.[0]).toContain(
      '/publishers/google/models/gemini-3.6-flash:streamGenerateContent',
    );
    expect(fetchImpl.mock.calls[0]?.[1]?.headers.authorization).toBe(
      'Bearer ya29.test',
    );
  });
});

/** A throwaway PKCS#8 PEM, so no fixture and no secret is needed. */
async function generatePem(): Promise<string> {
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
  const der = new Uint8Array(
    await crypto.subtle.exportKey('pkcs8', pair.privateKey),
  );
  let binary = '';
  for (const byte of der) binary += String.fromCharCode(byte);
  return `-----BEGIN PRIVATE KEY-----\n${btoa(binary).replace(/(.{64})/g, '$1\n')}\n-----END PRIVATE KEY-----\n`;
}
