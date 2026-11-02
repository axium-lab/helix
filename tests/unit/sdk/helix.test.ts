import { describe, it, expect, vi } from 'vitest';
import { Helix } from '../../../src/sdk/index.js';
import {
  OpenAITransport,
  OpenAICompatibleTransport,
  GeminiTransport,
} from '../../../src/transports/index.js';
import { geminiDialect, openaiDialect } from '../../../src/dialects/index.js';
import type { Transport } from '../../../src/transports/index.js';
import { isHelixError, FULL_CAPABILITIES } from '../../../src/core/index.js';
import type {
  DialectName,
  HelixRequest,
  HelixWarning,
} from '../../../src/core/index.js';
import { loadFixture } from '../../helpers/fixtures.js';

type Init = { method: string; headers: Record<string, string>; body?: string };
type FetchArgs = [url: string, init?: Init];

const respondWith = (body: unknown, status = 200) =>
  vi.fn(
    async (..._args: FetchArgs) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  );

const PROMPT: HelixRequest = {
  model: 'gpt-4o-mini',
  instructions: 'Be concise.',
  input: [{ role: 'user', content: [{ type: 'input_text', text: 'Say hello.' }] }],
  temperature: 0.5,
};

describe('Helix — construction', () => {
  it('resolves the dialect from the transport', () => {
    // The entire coupling between the two axes: the transport names its wire
    // format, and nothing else about either side knows the other.
    expect(new Helix({ transport: new OpenAITransport({ apiKey: 'k' }) }).dialect)
      .toBe(openaiDialect);

    expect(new Helix({ transport: new GeminiTransport({ apiKey: 'k' }) }).dialect)
      .toBe(geminiDialect);
  });

  it('accepts an explicit dialect for one not in the registry', () => {
    const helix = new Helix({
      transport: new OpenAITransport({ apiKey: 'k' }),
      dialect: geminiDialect,
    });
    expect(helix.dialect).toBe(geminiDialect);
  });

  it('throws rather than guessing for an unknown dialect', () => {
    // A wrong guess would produce requests the provider rejects for reasons that
    // look like a bug in the caller's own code.
    // A name outside the registry. Cast because `DialectName` is closed, which
    // is exactly what a third-party dialect has to do too.
    const rogue: Transport = {
      dialect: 'mistral' as DialectName,
      capabilities: FULL_CAPABILITIES,
      prepare: (req) => Promise.resolve(req),
      send: () => Promise.resolve({ status: 200, body: {} }),
      // eslint-disable-next-line require-yield
      sendStream: async function* () {
        throw new Error('unused');
      },
    };
    expect(() => new Helix({ transport: rogue })).toThrow(/No built-in dialect/);
  });

  it('exposes capabilities synchronously, spending no network', () => {
    const helix = new Helix({
      transport: new OpenAICompatibleTransport({
        baseUrl: 'https://vendor.example/v1',
        capabilities: { files: false },
      }),
    });
    expect(helix.capabilities.files).toBe(false);
    expect(helix.capabilities.streaming).toBe(true);
  });
});

describe('Helix — responses.create', () => {
  it('runs encode → send → decode and hands back the IR', async () => {
    const fetchImpl = respondWith(loadFixture('openai', 'simple.response.json'));
    const helix = new Helix({
      transport: new OpenAITransport({
        apiKey: 'sk-x',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    const res = await helix.responses.create(PROMPT);

    expect(res.output_text).toBe('Echo: Say hello in 3 words.');
    expect(res.finish_reason).toBe('end_turn');
    expect(res.metadata.provider).toBe('openai');

    // And the request that went out was built by the dialect.
    const sent = JSON.parse(fetchImpl.mock.calls[0]?.[1]?.body ?? '{}');
    expect(sent.messages[0]).toEqual({ role: 'system', content: 'Be concise.' });
    expect(sent.temperature).toBe(0.5);
  });

  it('sends the same IR to a different provider without changes', async () => {
    // The promise of the agnostic SDK: swapping the transport is the only edit.
    const fetchImpl = respondWith(loadFixture('gemini', 'simple.response.json'));
    const helix = new Helix({
      transport: new GeminiTransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    const res = await helix.responses.create({
      ...PROMPT,
      model: 'gemini-3.6-flash',
    });

    expect(res.output_text).toBe('Echo: Say hello in 3 words.');

    // Gemini shape on the wire, from an identical call.
    const url = fetchImpl.mock.calls[0]?.[0] ?? '';
    expect(url).toContain('models/gemini-3.6-flash:generateContent');
    const sent = JSON.parse(fetchImpl.mock.calls[0]?.[1]?.body ?? '{}');
    expect(sent.systemInstruction.parts[0].text).toBe('Be concise.');
    expect(sent.contents).toHaveLength(1);
  });

  it('picks the default surface, since there is no incoming one', async () => {
    // The SDK builds requests from scratch, so `Dialect.defaultSurface` is what
    // chooses a route — chat/completions for OpenAI.
    const fetchImpl = respondWith(loadFixture('openai', 'simple.response.json'));
    await new Helix({
      transport: new OpenAITransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    }).responses.create(PROMPT);

    expect(fetchImpl.mock.calls[0]?.[0]).toContain('/v1/chat/completions');
  });

  it('does not ask for streaming on create', async () => {
    const fetchImpl = respondWith(loadFixture('openai', 'simple.response.json'));
    await new Helix({
      transport: new OpenAITransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    }).responses.create(PROMPT);

    const sent = JSON.parse(fetchImpl.mock.calls[0]?.[1]?.body ?? '{}');
    expect(sent.stream).toBeUndefined();
  });
});

describe('Helix — errors arrive in one shape', () => {
  it('turns a provider error response into a HelixError', async () => {
    const fetchImpl = respondWith(
      loadFixture('openai', 'auth-error.response.json'),
      401,
    );
    const helix = new Helix({
      transport: new OpenAITransport({
        apiKey: 'bad',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    try {
      await helix.responses.create(PROMPT);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) {
        // Classified by status, not by OpenAI's misleading `invalid_request_error`.
        expect(err.category).toBe('auth_error');
        expect(err.httpStatus).toBe(401);
        expect(err.retryable).toBe(false);
      }
    }
  });

  it('turns a transport failure into a HelixError too', async () => {
    const fetchImpl = vi.fn(async (..._args: FetchArgs) => {
      throw new TypeError('fetch failed');
    });
    const helix = new Helix({
      transport: new OpenAITransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    await expect(helix.responses.create(PROMPT)).rejects.toSatisfy(
      (err: unknown) => isHelixError(err) && err.category === 'connection_error',
    );
  });

  it('normalises an unexpected failure instead of leaking it', async () => {
    // What `guard` is for: a malformed payload or a bug here must not reach the
    // caller as some foreign exception type. v0.1 passed SDK errors through raw.
    const fetchImpl = vi.fn(async (..._args: FetchArgs) => {
      throw new RangeError('something odd');
    });

    await expect(
      new Helix({
        transport: new OpenAITransport({
          apiKey: 'k',
          fetchImpl: fetchImpl as unknown as typeof fetch,
        }),
      }).responses.create(PROMPT),
    ).rejects.toSatisfy((err: unknown) => isHelixError(err));
  });
});

describe('Helix — warnings', () => {
  it('reports parameters the provider cannot express', async () => {
    const seen: HelixWarning[] = [];
    const fetchImpl = respondWith(loadFixture('openai', 'simple.response.json'));

    const helix = new Helix({
      transport: new OpenAITransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
      onWarning: (warnings) => seen.push(...warnings),
    });

    await helix.responses.create({ ...PROMPT, top_k: 40 });

    expect(seen.map((w) => w.param)).toContain('top_k');
  });

  it('does not fail by default when something is dropped', async () => {
    // Passing one params object to several providers is a legitimate use of this
    // SDK; one of them lacking top_k should not be fatal.
    const fetchImpl = respondWith(loadFixture('openai', 'simple.response.json'));
    const helix = new Helix({
      transport: new OpenAITransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    await expect(
      helix.responses.create({ ...PROMPT, top_k: 40 }),
    ).resolves.toBeDefined();
  });

  it('can be told to fail instead', async () => {
    const helix = new Helix({
      transport: new OpenAITransport({ apiKey: 'k' }),
      encodeOptions: { onUnsupported: 'throw' },
    });

    await expect(
      helix.responses.create({ ...PROMPT, top_k: 40 }),
    ).rejects.toSatisfy((err: unknown) => isHelixError(err));
  });
});

describe('Helix — test.connection', () => {
  it('is true when the endpoint accepts the request', async () => {
    const fetchImpl = respondWith(loadFixture('openai', 'models-list.response.json'));
    const helix = new Helix({
      transport: new OpenAITransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    expect(await helix.test.connection()).toBe(true);
    // Cheapest request that still exercises auth: nothing generated, nothing billed.
    expect(fetchImpl.mock.calls[0]?.[0]).toContain('/v1/models');
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe('GET');
  });

  it('is false on bad credentials, without throwing', async () => {
    const fetchImpl = respondWith(
      loadFixture('openai', 'auth-error.response.json'),
      401,
    );
    const helix = new Helix({
      transport: new OpenAITransport({
        apiKey: 'bad',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });
    expect(await helix.test.connection()).toBe(false);
  });

  it('is false when the host is unreachable, without throwing', async () => {
    // A health check that can throw is one every caller has to wrap.
    const fetchImpl = vi.fn(async (..._args: FetchArgs) => {
      throw new TypeError('fetch failed');
    });
    const helix = new Helix({
      transport: new OpenAITransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });
    expect(await helix.test.connection()).toBe(false);
  });

  it('works against Gemini too', async () => {
    const fetchImpl = respondWith(loadFixture('gemini', 'models-list.response.json'));
    const helix = new Helix({
      transport: new GeminiTransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    expect(await helix.test.connection()).toBe(true);
    expect(fetchImpl.mock.calls[0]?.[0]).toContain('/v1beta/models');
  });
});

describe('Helix — declared gaps', () => {
  const helix = new Helix({ transport: new OpenAITransport({ apiKey: 'k' }) });

  it('uploads a file through the SDK', async () => {
    const fetchImpl = respondWith({
      id: 'file-abc',
      object: 'file',
      bytes: 11,
      created_at: 1754300000,
      filename: 'note.txt',
      purpose: 'user_data',
      status: 'processed',
    });

    const uploaded = await new Helix({
      transport: new OpenAITransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    }).files.create({
      file: new TextEncoder().encode('hello world'),
      filename: 'note.txt',
      mime_type: 'text/plain',
    });

    expect(uploaded.id).toBe('file-abc');
    expect(uploaded.status).toBe('ready');
    expect(uploaded.bytes).toBe(11);

    // The transport built a real FormData and dropped the JSON content type.
    const init = fetchImpl.mock.calls[0]?.[1] as unknown as {
      body: FormData;
      headers: Record<string, string>;
    };
    expect(init.body).toBeInstanceOf(FormData);
    expect('content-type' in init.headers).toBe(false);
    expect(init.body.get('purpose')).toBe('user_data');
  });

  it('streams through the SDK without touching the network in a unit test', async () => {
    // This test previously asserted that streaming threw — and did so by reaching
    // api.openai.com for real, because it had no fetchImpl. Both are fixed: the
    // stream is served from a canned SSE body.
    const sse =
      'data: {"id":"chatcmpl-u","object":"chat.completion.chunk","created":1,' +
      '"model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"streamed"},' +
      '"finish_reason":null}]}\n\n' +
      'data: {"id":"chatcmpl-u","choices":[{"index":0,"delta":{},' +
      '"finish_reason":"stop"}]}\n\n' +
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

    const streaming = new Helix({
      transport: new OpenAITransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    const events = [];
    for await (const event of streaming.responses.stream(PROMPT)) {
      events.push(event);
    }

    expect(events[0]?.type).toBe('response.start');
    const done = events[events.length - 1];
    expect(done?.type).toBe('response.done');
    if (done?.type !== 'response.done') return;
    expect(done.response.output_text).toBe('streamed');

    // And the request went out asking for a stream.
    const sent = JSON.parse(fetchImpl.mock.calls[0]?.[1]?.body ?? '{}');
    expect(sent.stream).toBe(true);
    expect(fetchImpl.mock.calls[0]?.[1]?.headers.accept).toBe(
      'text/event-stream',
    );
  });

  it('still answers capabilities.files honestly for those gaps', () => {
    // Answerable today without spending a request, even though files.* is not
    // implemented: it describes the endpoint, not our progress.
    expect(helix.capabilities.files).toBe(true);
  });
});

describe('Helix — extensibility', () => {
  it('can be subclassed to wrap every call', async () => {
    // What `guard` being protected buys: the parent project adds telemetry,
    // caching or retries without Helix knowing.
    const calls: string[] = [];

    class Instrumented extends Helix {
      protected override async guard<T>(fn: () => Promise<T>): Promise<T> {
        calls.push('start');
        try {
          return await super.guard(fn);
        } finally {
          calls.push('end');
        }
      }
    }

    const fetchImpl = respondWith(loadFixture('openai', 'simple.response.json'));
    const helix = new Instrumented({
      transport: new OpenAITransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    });

    await helix.responses.create(PROMPT);
    expect(calls).toEqual(['start', 'end']);
  });
});
