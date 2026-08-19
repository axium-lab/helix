import { describe, it, expect, vi } from 'vitest';
import {
  resolveUrl,
  performRequest,
  performStreamRequest,
} from '../../../src/transports/http.js';
import { isHelixError } from '../../../src/core/index.js';
import type { WireRequest } from '../../../src/core/index.js';

const GET: WireRequest = { method: 'GET', path: '/v1/models' };
const provider = 'test';

/**
 * Fetch init as seen from a test. `RequestInit` is a DOM global and out of scope
 * here (`lib: ["ES2022"]`), and the mocks need their parameters declared anyway so
 * that `mock.calls[n][1]` is typed rather than an empty tuple.
 */
type Init = { method: string; headers: Record<string, string>; body?: string };
type FetchArgs = [url: string, init?: Init];

describe('resolveUrl — the version duplication problem', () => {
  it('adds the version when the base URL is a bare origin', () => {
    expect(resolveUrl('https://api.openai.com', '/v1/chat/completions')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
  });

  it('does not duplicate a version the base URL already has', () => {
    // The ecosystem convention: OpenAI's own SDK, Groq's and OpenRouter's docs all
    // use a base URL ending in /v1. Joining naively would give /v1/v1/….
    expect(resolveUrl('https://api.openai.com/v1', '/v1/chat/completions')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
  });

  it('handles our own mock, which publishes a versioned base URL', () => {
    expect(
      resolveUrl('https://api.llm-mock.dev/openai/v1', '/v1/chat/completions'),
    ).toBe('https://api.llm-mock.dev/openai/v1/chat/completions');
  });

  it('works for Gemini, whose version is not v1', () => {
    expect(
      resolveUrl('https://api.llm-mock.dev/gemini', '/v1beta/models/x:generateContent'),
    ).toBe('https://api.llm-mock.dev/gemini/v1beta/models/x:generateContent');

    expect(
      resolveUrl('https://api.llm-mock.dev/gemini/v1beta', '/v1beta/models/x:generateContent'),
    ).toBe('https://api.llm-mock.dev/gemini/v1beta/models/x:generateContent');
  });

  it('only ever deduplicates version-shaped segments', () => {
    // The guard that makes this safe rather than clever: a base URL ending in
    // /models must not swallow a path starting with /models/.
    expect(resolveUrl('https://host/models', '/models/gpt-4o')).toBe(
      'https://host/models/models/gpt-4o',
    );
    expect(resolveUrl('https://host/openai', '/openai/v1/models')).toBe(
      'https://host/openai/openai/v1/models',
    );
  });

  it('keeps /upload before the version, which is where Gemini puts it', () => {
    // The case that made this matter: dropping the path's leading segment gave
    // …/v1beta/upload/v1beta/files, and Google answers 404 to it.
    expect(
      resolveUrl(
        'https://generativelanguage.googleapis.com/v1beta',
        '/upload/v1beta/files',
      ),
    ).toBe('https://generativelanguage.googleapis.com/upload/v1beta/files');

    // And unversioned bases were never affected.
    expect(
      resolveUrl('https://api.llm-mock.dev/gemini', '/upload/v1beta/files'),
    ).toBe('https://api.llm-mock.dev/gemini/upload/v1beta/files');
  });

  it('does not deduplicate a different version', () => {
    // /v1 base with a /v1beta path is not a duplicate — it is a mismatch, and
    // silently merging them would hide a real configuration error.
    expect(resolveUrl('https://host/v1', '/v1beta/models')).toBe(
      'https://host/v1/v1beta/models',
    );
  });

  it('tolerates trailing slashes and missing leading slashes', () => {
    expect(resolveUrl('https://host/v1/', '/v1/models')).toBe(
      'https://host/v1/models',
    );
    expect(resolveUrl('https://host', 'v1/models')).toBe('https://host/v1/models');
  });

  it('appends query parameters', () => {
    const url = resolveUrl('https://host', '/v1beta/models/x:streamGenerateContent', {
      alt: 'sse',
      key: 'abc',
    });
    expect(url).toContain('alt=sse');
    expect(url).toContain('key=abc');
  });

  it('encodes query values', () => {
    expect(resolveUrl('https://host', '/x', { q: 'a b&c' })).toContain(
      'q=a+b%26c',
    );
  });
});

describe('performRequest', () => {
  it('returns an error status as data, without throwing', async () => {
    // The core division of labour: only the dialect can read a provider's error
    // body, so a 429 is a WireResponse, not an exception.
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: 'slow down' } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        }),
    );

    const res = await performRequest('https://host/x', GET, {
      provider,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: { message: 'slow down' } });
  });

  it('lowercases response header names', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('{}', { status: 200, headers: { 'X-Request-Id': 'req_1' } }),
    );
    const res = await performRequest('https://host/x', GET, {
      provider,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.headers?.['x-request-id']).toBe('req_1');
  });

  it('hands back a non-JSON body as a string', async () => {
    // Gateways return HTML error pages with a JSON content type more often than
    // anyone would like.
    const fetchImpl = vi.fn(
      async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
    );
    const res = await performRequest('https://host/x', GET, {
      provider,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.body).toBe('<html>502 Bad Gateway</html>');
  });

  it('turns an unreachable host into a 502 connection_error', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });

    try {
      await performRequest('https://host/x', GET, {
        provider,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) {
        expect(err.category).toBe('connection_error');
        // From the client's point of view, Helix is the gateway that failed.
        expect(err.httpStatus).toBe(502);
        expect(err.retryable).toBe(true);
      }
    }
  });

  it('turns a timeout into a 504', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: { signal?: AbortSignal }) => {
      // Never resolves on its own; only the abort ends it.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    });

    try {
      await performRequest('https://host/x', GET, {
        provider,
        timeoutMs: 10,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) {
        expect(err.category).toBe('timeout');
        expect(err.httpStatus).toBe(504);
      }
    }
  });

  it('omits the body entirely for a GET', async () => {
    // Not `body: undefined`: exactOptionalPropertyTypes rejects that, and some
    // runtimes treat the two differently.
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) => new Response('{}', { status: 200 }),
    );
    await performRequest('https://host/x', GET, {
      provider,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const init = fetchImpl.mock.calls[0]?.[1];
    expect(init).toBeDefined();
    expect(init && 'body' in init).toBe(false);
  });

  it('serialises an object body as JSON and passes strings through', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) => new Response('{}', { status: 200 }),
    );

    await performRequest(
      'https://host/x',
      { method: 'POST', path: '/x', body: { a: 1 } },
      { provider, fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe('{"a":1}');

    await performRequest(
      'https://host/x',
      { method: 'POST', path: '/x', body: 'raw text' },
      { provider, fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(fetchImpl.mock.calls[1]?.[1]?.body).toBe('raw text');
  });
});

describe('performStreamRequest', () => {
  const streamOf = (...parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) {
          controller.enqueue(new TextEncoder().encode(part));
        }
        controller.close();
      },
    });

  it('yields the body in chunks', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(streamOf('hello ', 'world'), { status: 200 }),
    );

    const chunks: string[] = [];
    for await (const chunk of performStreamRequest('https://host/x', GET, {
      provider,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })) {
      chunks.push(new TextDecoder().decode(chunk));
    }
    expect(chunks.join('')).toBe('hello world');
  });

  it('throws before yielding when the response opens with an error', async () => {
    // There is no stream to hand over, and the dialect needs the error body whole.
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"nope"}}', { status: 400 }),
    );

    await expect(async () => {
      for await (const _ of performStreamRequest('https://host/x', GET, {
        provider,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })) {
        expect.unreachable('should not yield');
      }
    }).rejects.toThrow(/rejected the streaming request/);
  });

  it('does not time out a long stream once headers have arrived', async () => {
    // The timeout bounds time-to-first-response, not stream length. Bounding the
    // whole stream would kill a long generation partway through.
    const fetchImpl = vi.fn(
      async () => new Response(streamOf('a', 'b', 'c'), { status: 200 }),
    );

    const received: string[] = [];
    for await (const chunk of performStreamRequest('https://host/x', GET, {
      provider,
      timeoutMs: 20,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })) {
      received.push(new TextDecoder().decode(chunk));
      // Outlive the timeout deliberately.
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(received).toEqual(['a', 'b', 'c']);
  });
});

describe('multipart bodies', () => {
  const upload = (): WireRequest => ({
    method: 'POST',
    path: '/v1/files',
    // The dialect set this, as it does for every JSON request.
    headers: { 'content-type': 'application/json' },
    body: {
      kind: 'multipart',
      parts: [
        { name: 'purpose', value: 'user_data' },
        {
          name: 'file',
          value: new TextEncoder().encode('hello world'),
          filename: 'note.txt',
          contentType: 'text/plain',
        },
      ],
    },
  });

  it('converts the plain description into a real FormData', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) => new Response('{}', { status: 200 }),
    );
    await performRequest('https://host/x', upload(), {
      provider,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const body = (fetchImpl.mock.calls[0]?.[1] as unknown as { body: FormData })
      .body;
    expect(body).toBeInstanceOf(FormData);

    // A plain field stays a string...
    expect(body.get('purpose')).toBe('user_data');

    // ...and a part with a filename becomes an attachment.
    const file = body.get('file');
    expect(file).toBeInstanceOf(Blob);
    if (!(file instanceof Blob)) return;
    expect(file.type).toBe('text/plain');
    expect(await file.text()).toBe('hello world');
    expect((file as File).name).toBe('note.txt');
  });

  it('removes the content-type so fetch can set the boundary', async () => {
    // The failure this prevents: a multipart content type without its boundary
    // leaves the server unable to find the part separator, and the upload fails
    // with a parse error naming the wrong cause.
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) => new Response('{}', { status: 200 }),
    );
    await performRequest('https://host/x', upload(), {
      provider,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const headers = fetchImpl.mock.calls[0]?.[1]?.headers ?? {};
    expect('content-type' in headers).toBe(false);
  });

  it('leaves the content-type alone for a JSON body', async () => {
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) => new Response('{}', { status: 200 }),
    );
    await performRequest(
      'https://host/x',
      {
        method: 'POST',
        path: '/x',
        headers: { 'content-type': 'application/json' },
        body: { a: 1 },
      },
      { provider, fetchImpl: fetchImpl as unknown as typeof fetch },
    );

    expect(fetchImpl.mock.calls[0]?.[1]?.headers['content-type']).toBe(
      'application/json',
    );
  });

  it('does not mistake a JSON payload carrying a kind field', async () => {
    // `WireRequest.body` is `unknown`, so the discriminator has to be safe. It is
    // checked together with `parts` being an array.
    const fetchImpl = vi.fn(
      async (..._args: FetchArgs) => new Response('{}', { status: 200 }),
    );
    await performRequest(
      'https://host/x',
      { method: 'POST', path: '/x', body: { kind: 'multipart', model: 'm' } },
      { provider, fetchImpl: fetchImpl as unknown as typeof fetch },
    );

    expect(fetchImpl.mock.calls[0]?.[1]?.body).toBe(
      '{"kind":"multipart","model":"m"}',
    );
  });
});
