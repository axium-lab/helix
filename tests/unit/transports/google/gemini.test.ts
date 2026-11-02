import { describe, it, expect, vi } from 'vitest';
import { GeminiTransport } from '../../../../src/transports/google/gemini.js';
import { geminiDialect } from '../../../../src/dialects/index.js';
import type { WireRequest } from '../../../../src/core/index.js';

type Init = { method: string; headers: Record<string, string>; body?: string };
type FetchArgs = [url: string, init?: Init];

const okFetch = () =>
  vi.fn(async (..._args: FetchArgs) => new Response('{"ok":true}', { status: 200 }));

const GENERATE: WireRequest = {
  method: 'POST',
  path: '/v1beta/models/gemini-3.6-flash:generateContent',
  headers: { 'content-type': 'application/json' },
  body: { contents: [] },
};

describe('GeminiTransport', () => {
  it('reports the dialect and full capabilities', () => {
    const transport = new GeminiTransport({ apiKey: 'k' });
    expect(transport.dialect).toBe('gemini');
    expect(transport.capabilities.files).toBe(true);
  });

  it('sends the key as a header, not in the query', async () => {
    // A query parameter lands in access logs, proxy logs and browser history.
    const prepared = await new GeminiTransport({ apiKey: 'secret' }).prepare(
      GENERATE,
    );

    expect(prepared.headers?.['x-goog-api-key']).toBe('secret');
    expect(prepared.query).toBeUndefined();
  });

  it('resolves the versioned path against the default origin', async () => {
    const fetchImpl = okFetch();
    await new GeminiTransport({
      apiKey: 'k',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(GENERATE);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent',
    );
  });

  it('does not duplicate the version when the base URL carries it', async () => {
    const fetchImpl = okFetch();
    await new GeminiTransport({
      apiKey: 'k',
      baseUrl: 'https://api.llm-mock.dev/gemini/v1beta',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(GENERATE);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://api.llm-mock.dev/gemini/v1beta/models/gemini-3.6-flash:generateContent',
    );
  });
});

describe('GeminiTransport — the query belongs to the dialect', () => {
  it('preserves alt=sse, which the dialect puts there', async () => {
    // The concrete reason auth is a header: the streaming route already owns the
    // query, and writing a key into it would mean merging maps and risking a clash.
    const decoded = geminiDialect.decodeRequest({
      method: 'POST',
      path: '/v1beta/models/gemini-3.6-flash:streamGenerateContent',
      body: { contents: [] },
    });
    const { wire } = geminiDialect.encodeRequest(decoded);
    expect(wire.query).toEqual({ alt: 'sse' });

    const prepared = await new GeminiTransport({ apiKey: 'k' }).prepare(wire);

    // Untouched by prepare...
    expect(prepared.query).toEqual({ alt: 'sse' });
    expect(prepared.headers?.['x-goog-api-key']).toBe('k');
  });

  it('carries alt=sse through to the resolved URL', async () => {
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {}\n\n'));
        controller.close();
      },
    });
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) => new Response(streamBody, { status: 200 }),
    );

    const transport = new GeminiTransport({
      apiKey: 'k',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    for await (const _ of transport.sendStream({
      ...GENERATE,
      path: '/v1beta/models/gemini-3.6-flash:streamGenerateContent',
      query: { alt: 'sse' },
    })) {
      // drain
    }

    const url = fetchImpl.mock.calls[0]?.[0] ?? '';
    expect(url).toContain(':streamGenerateContent');
    expect(url).toContain('alt=sse');
    // No key in the URL, even on the streaming path.
    expect(url).not.toContain('secret');
    expect(url).not.toContain('key=');
  });
});

describe('GeminiTransport — pairing courier with translator', () => {
  it('declares the dialect that can read its wire', () => {
    // The field that makes the assembly possible without either side knowing the
    // other: the transport names its dialect, and the caller looks it up.
    const transport = new GeminiTransport({ apiKey: 'k' });
    expect(transport.dialect).toBe(geminiDialect.name);
  });

  it('sends a request the gemini dialect built, unmodified except for auth', async () => {
    const fetchImpl = okFetch();
    const decoded = geminiDialect.decodeRequest(GENERATE);
    const { wire } = geminiDialect.encodeRequest(decoded);

    await new GeminiTransport({
      apiKey: 'k',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }).send(wire);

    const init = fetchImpl.mock.calls[0]?.[1];
    expect(init?.method).toBe('POST');
    // The body is exactly what the dialect produced; the transport never reads it.
    expect(JSON.parse(init?.body ?? '{}')).toEqual(wire.body);
  });
});
