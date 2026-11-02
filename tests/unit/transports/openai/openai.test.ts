import { describe, it, expect, vi } from 'vitest';
import {
  OpenAITransport,
  OpenAICompatibleTransport,
} from '../../../../src/transports/openai/openai.js';
import { isHelixError } from '../../../../src/core/index.js';
import type { WireRequest } from '../../../../src/core/index.js';

type Init = { method: string; headers: Record<string, string>; body?: string };
type FetchArgs = [url: string, init?: Init];

const okFetch = () =>
  vi.fn(async (..._args: FetchArgs) => new Response('{"ok":true}', { status: 200 }));

const POST: WireRequest = {
  method: 'POST',
  path: '/v1/chat/completions',
  headers: { 'content-type': 'application/json' },
  body: { model: 'gpt-4o-mini' },
};

describe('OpenAITransport', () => {
  it('reports the dialect it speaks', () => {
    // The field that pairs a courier with a translator.
    const transport = new OpenAITransport({ apiKey: 'sk-x' });
    expect(transport.dialect).toBe('openai');
    expect(transport.capabilities).toEqual({
      streaming: true,
      files: true,
      models: true,
      tools: true,
      responseState: true,
    });
  });

  it('adds bearer auth without touching the body', () => {
    const transport = new OpenAITransport({ apiKey: 'sk-secret' });
    return transport.prepare(POST).then((prepared) => {
      expect(prepared.headers?.authorization).toBe('Bearer sk-secret');
      expect(prepared.headers?.['content-type']).toBe('application/json');
      // A transport carries the envelope; it does not read the letter.
      expect(prepared.body).toEqual(POST.body);
      expect(prepared.path).toBe(POST.path);
    });
  });

  it('adds organization and project headers only when given', async () => {
    const bare = await new OpenAITransport({ apiKey: 'k' }).prepare(POST);
    expect(bare.headers?.['openai-organization']).toBeUndefined();

    const full = await new OpenAITransport({
      apiKey: 'k',
      organization: 'org-1',
      project: 'proj-1',
    }).prepare(POST);
    expect(full.headers?.['openai-organization']).toBe('org-1');
    expect(full.headers?.['openai-project']).toBe('proj-1');
  });

  it('defaults to the OpenAI origin and resolves the versioned path', async () => {
    const fetchImpl = okFetch();
    await new OpenAITransport({
      apiKey: 'k',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(POST);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
  });

  it('accepts a base URL that already ends in the version', async () => {
    // What people copy out of a vendor's docs.
    const fetchImpl = okFetch();
    await new OpenAITransport({
      apiKey: 'k',
      baseUrl: 'https://api.openai.com/v1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(POST);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
  });

  it('lowercases header names it is handed', async () => {
    const transport = new OpenAITransport({ apiKey: 'k' });
    const prepared = await transport.prepare({
      ...POST,
      headers: { 'Content-Type': 'application/json', 'X-Custom': 'v' },
    });

    // The WireRequest contract: lowercase, so lookups cannot miss.
    expect(Object.keys(prepared.headers ?? {})).toEqual(
      expect.arrayContaining(['content-type', 'x-custom', 'authorization']),
    );
    expect(prepared.headers?.['Content-Type']).toBeUndefined();
  });

  it('returns an error status as data rather than throwing', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response('{"error":{"message":"bad key"}}', { status: 401 }),
    );
    const res = await new OpenAITransport({
      apiKey: 'k',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(POST);

    // Only the dialect can read a provider's error body, so this is not an
    // exception — it is a response with a 401 in it.
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: { message: 'bad key' } });
  });

  it('throws when the endpoint is unreachable', async () => {
    const fetchImpl = vi.fn(async (..._args: FetchArgs) => {
      throw new TypeError('fetch failed');
    });

    await expect(
      new OpenAITransport({
        apiKey: 'k',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }).send(POST),
    ).rejects.toSatisfy((err: unknown) => {
      return isHelixError(err) && err.category === 'connection_error';
    });
  });
});

describe('OpenAITransport — streaming', () => {
  const streamOf = (...parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const p of parts) controller.enqueue(new TextEncoder().encode(p));
        controller.close();
      },
    });

  it('asks for an event stream, which is HTTP negotiation not dialect work', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) =>
        new Response(streamOf('data: a\n\n'), { status: 200 }),
    );

    const chunks: string[] = [];
    for await (const chunk of new OpenAITransport({
      apiKey: 'k',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).sendStream(POST)) {
      chunks.push(new TextDecoder().decode(chunk));
    }

    expect(chunks.join('')).toBe('data: a\n\n');
    expect(fetchImpl.mock.calls[0]?.[1]?.headers.accept).toBe('text/event-stream');
    // And auth is still applied on the streaming path.
    expect(fetchImpl.mock.calls[0]?.[1]?.headers.authorization).toBe('Bearer k');
  });
});

describe('OpenAICompatibleTransport', () => {
  it('speaks the openai dialect from a different address', () => {
    // The point of the transport axis: Groq is not a format, it is an address.
    const groq = new OpenAICompatibleTransport({
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: 'gsk_x',
    });
    expect(groq.dialect).toBe('openai');
  });

  it('sends no auth header when there is no key', async () => {
    // A local Ollama needs none, and `Authorization: Bearer undefined` is rejected
    // outright by some servers.
    const prepared = await new OpenAICompatibleTransport({
      baseUrl: 'http://localhost:11434/v1',
    }).prepare(POST);

    expect(prepared.headers?.authorization).toBeUndefined();
  });

  it('lets an endpoint declare what it does not implement', () => {
    // Compatibility is partial in practice: plenty of vendors serve
    // /chat/completions and nothing else.
    const transport = new OpenAICompatibleTransport({
      baseUrl: 'https://vendor.example/v1',
      // A `/chat/completions`-only vendor stores nothing either, which is what
      // `responseState: false` says.
      capabilities: { files: false, models: false, responseState: false },
    });

    expect(transport.capabilities).toEqual({
      streaming: true,
      files: false,
      models: false,
      tools: true,
      responseState: false,
    });
  });

  it('works against our own mock with no special mocking layer', async () => {
    // The payoff of transport being a separate axis: llm-mock is just an endpoint.
    const fetchImpl = okFetch();
    await new OpenAICompatibleTransport({
      baseUrl: 'https://api.llm-mock.dev/openai/v1',
      apiKey: 'sk-mock-key-01',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(POST);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://api.llm-mock.dev/openai/v1/chat/completions',
    );
    expect(fetchImpl.mock.calls[0]?.[1]?.headers.authorization).toBe(
      'Bearer sk-mock-key-01',
    );
  });
});
