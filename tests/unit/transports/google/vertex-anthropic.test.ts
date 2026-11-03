import { describe, it, expect, vi } from 'vitest';
import { VertexAnthropicTransport } from '../../../../src/transports/google/vertex-anthropic.js';
import { transports } from '../../../../src/transports/index.js';
import { Helix } from '../../../../src/sdk/index.js';
import { anthropicDialect } from '../../../../src/dialects/index.js';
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

const config = {
  projectId: 'my-project',
  location: 'global',
  accessToken: 'ya29.test',
};

/** What the anthropic.vertex surface hands over: model and verb in the path. */
const POST: WireRequest = {
  method: 'POST',
  path: '/v1/models/claude-haiku-5-5:rawPredict',
  headers: { 'content-type': 'application/json' },
  body: { anthropic_version: 'vertex-2023-10-16', max_tokens: 1, messages: [] },
};

/**
 * Claude on Vertex AI: the `anthropic` dialect behind Google's publisher
 * endpoints. Like Gemini Enterprise, it rewrites paths without reading a body —
 * the dialect's Vertex surface already put the model and the verb there.
 */

describe('VertexAnthropicTransport — same dialect, different address', () => {
  it('speaks the anthropic dialect and reports what Vertex lacks', () => {
    const transport = new VertexAnthropicTransport(config);
    expect(transport.dialect).toBe(anthropicDialect.name);
    expect(transport.capabilities).toEqual({
      streaming: true,
      files: false,
      models: false,
      tools: true,
      responseState: false,
    });
    expect(transports.vertexAnthropic(config)).toBeInstanceOf(VertexAnthropicTransport);
  });

  it('carries the model and the verb over to the anthropic publisher prefix', async () => {
    const fetchImpl = okFetch();
    await new VertexAnthropicTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(POST);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global' +
        '/publishers/anthropic/models/claude-haiku-5-5:rawPredict',
    );
  });

  it('keeps the streaming verb intact', async () => {
    const fetchImpl = okFetch();
    await new VertexAnthropicTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send({ ...POST, path: '/v1/models/claude-haiku-5-5:streamRawPredict' });

    expect(fetchImpl.mock.calls[0]?.[0]).toContain('/models/claude-haiku-5-5:streamRawPredict');
  });

  it('builds the three host shapes from the location', async () => {
    const urlFor = async (location: string) => {
      const fetchImpl = okFetch();
      await new VertexAnthropicTransport({
        ...config,
        location,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }).send(POST);
      return fetchImpl.mock.calls[0]?.[0] ?? '';
    };

    expect(await urlFor('global')).toContain(
      'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/',
    );
    expect(await urlFor('us')).toContain(
      'https://aiplatform.us.rep.googleapis.com/v1/projects/my-project/locations/us/',
    );
    expect(await urlFor('us-east5')).toContain(
      'https://us-east5-aiplatform.googleapis.com/v1/projects/my-project/locations/us-east5/',
    );
  });

  it('lets a base URL stand in for the host, trailing slash and all', async () => {
    const fetchImpl = okFetch();
    await new VertexAnthropicTransport({
      ...config,
      baseUrl: 'https://mock.example/',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(POST);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://mock.example/v1/projects/my-project/locations/global/publishers/anthropic/models/claude-haiku-5-5:rawPredict',
    );
  });

  it('authenticates with a bearer token and forwards no credential or version header', async () => {
    const prepared = await new VertexAnthropicTransport(config).prepare({
      ...POST,
      headers: {
        ...POST.headers,
        'X-Api-Key': 'theirs',
        Authorization: 'Bearer theirs',
        'anthropic-version': '2023-06-01',
      },
    });

    expect(prepared.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer ya29.test',
    });
    // The envelope is carried; the letter is not read.
    expect(prepared.body).toEqual(POST.body);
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
    for await (const chunk of new VertexAnthropicTransport({
      ...config,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).sendStream({ ...POST, path: '/v1/models/claude-haiku-5-5:streamRawPredict' })) {
      chunks.push(new TextDecoder().decode(chunk));
    }
    expect(chunks.join('')).toContain('event: ping');
    expect(fetchImpl.mock.calls[0]?.[1]?.headers.accept).toBe('text/event-stream');
  });
});

describe('VertexAnthropicTransport — what it refuses', () => {
  const refusal = async (path: string, method: WireRequest['method'] = 'POST') => {
    try {
      await new VertexAnthropicTransport(config).prepare({ method, path, body: {} });
      expect.unreachable('should have thrown');
      return '';
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (!isHelixError(err)) return '';
      expect(err.category).toBe('invalid_request');
      expect(err.provider).toBe('vertex-anthropic');
      return err.message;
    }
  };

  it('names the surface to set when the default one shows up', async () => {
    // The common mistake: a Helix instance without `encodeOptions.surface`.
    expect(await refusal('/v1/messages')).toContain("surface: 'anthropic.vertex'");
  });

  it('names the missing Models and Files APIs', async () => {
    expect(await refusal('/v1/models', 'GET')).toContain('Models API');
    expect(await refusal('/v1/models/claude-haiku-5-5', 'GET')).toContain('Models API');
    expect(await refusal('/v1/files')).toContain('Files API');
    expect(await refusal('/v1/files/file_1', 'DELETE')).toContain('Files API');
  });

  it('does not forward anything it did not recognise', async () => {
    expect(await refusal('/v1/messages/count_tokens')).toContain('does not serve');
  });
});

describe('VertexAnthropicTransport — zero translation code', () => {
  it('runs a full generation through the unmodified anthropic dialect', async () => {
    // The payoff: a surface on the dialect plus an address here, and no mapper,
    // no fixtures, no body read anywhere in the transport.
    const fetchImpl = okFetch(loadFixture('anthropic', 'simple.response.json'));
    const helix = new Helix({
      transport: new VertexAnthropicTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
      encodeOptions: { surface: 'anthropic.vertex' },
    });

    const res = await helix.responses.create({
      model: 'claude-haiku-5-5',
      max_output_tokens: 16,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    });

    expect(res.object).toBe('response');
    expect(res.output_text.length).toBeGreaterThan(0);
    expect(res.metadata.provider).toBe('anthropic');

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global' +
        '/publishers/anthropic/models/claude-haiku-5-5:rawPredict',
    );
    expect(init?.headers.authorization).toBe('Bearer ya29.test');
    expect(init?.headers['anthropic-version']).toBeUndefined();
    const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
    expect(body.model).toBeUndefined();
    expect(body.anthropic_version).toBe('vertex-2023-10-16');
  });

  it('fails loudly, and before the network, when the surface was not set', async () => {
    const fetchImpl = okFetch();
    const helix = new Helix({
      transport: new VertexAnthropicTransport({
        ...config,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });
    await expect(
      helix.responses.create({
        model: 'claude-haiku-5-5',
        max_output_tokens: 16,
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      }),
    ).rejects.toSatisfy(
      (err: unknown) => isHelixError(err) && err.message.includes('anthropic.vertex'),
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
