import { describe, it, expect } from 'vitest';
import { openaiDialect, dialects } from '../../../../src/dialects/index.js';
import { isHelixError, HelixError } from '../../../../src/core/index.js';
import type { WireRequest } from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';
import { generation } from '../../../helpers/ir.js';

/**
 * The OpenAI dialect end to end.
 *
 * The pieces are covered by their own suites; this exercises the assembly — the
 * surface dispatch, the error path, and the full inbound → outbound → inbound
 * loop a proxy performs.
 */

const chatRequest = (body: unknown): WireRequest => ({
  method: 'POST',
  path: '/v1/chat/completions',
  body,
});

describe('openai dialect — assembly', () => {
  it('is registered and named', () => {
    expect(openaiDialect.name).toBe('openai');
    expect(dialects.openai).toBe(openaiDialect);
  });

  it('recognises both surfaces and records which was used', () => {
    expect(
      openaiDialect.decodeRequest(chatRequest({ model: 'm', messages: [] })).source,
    ).toEqual({ dialect: 'openai', surface: 'openai.chat' });

    expect(
      openaiDialect.decodeRequest({
        method: 'POST',
        path: '/v1/responses',
        body: { model: 'm', input: 'hi' },
      }).source,
    ).toEqual({ dialect: 'openai', surface: 'openai.responses' });
  });

  it('recognises model routes without a body', () => {
    expect(
      openaiDialect.decodeRequest({ method: 'GET', path: '/v1/models' }),
    ).toMatchObject({ operation: 'models.list' });

    expect(
      openaiDialect.decodeRequest({ method: 'GET', path: '/v1/models/gpt-4o' }),
    ).toMatchObject({ operation: 'models.get', model: 'gpt-4o' });
  });

  it('throws not_found for a path it does not serve', () => {
    try {
      openaiDialect.decodeRequest({ method: 'POST', path: '/v1/embeddings' });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) {
        expect(err.category).toBe('not_found');
        expect(err.httpStatus).toBe(404);
      }
    }
  });
});

describe('openai dialect — surface dispatch on the way out', () => {
  it('keeps the original surface for a same-dialect round trip', () => {
    const decoded = openaiDialect.decodeRequest({
      method: 'POST',
      path: '/v1/responses',
      body: { model: 'm', input: 'hi' },
    });
    expect(openaiDialect.encodeRequest(decoded).wire.path).toBe('/v1/responses');
  });

  it('falls back to chat/completions for a foreign source', () => {
    // What a Gemini -> OpenAI translation looks like. chat/completions is the
    // surface the whole OpenAI-compatible ecosystem implements; /responses is
    // still OpenAI-only.
    const fromGemini = {
      operation: 'responses.create' as const,
      stream: false,
      request: { model: 'gpt-4o-mini', input: [] },
      source: { dialect: 'gemini' as const, surface: 'gemini.generate' },
    };
    expect(openaiDialect.encodeRequest(fromGemini).wire.path).toBe(
      '/v1/chat/completions',
    );
  });

  it('sets the content type and method on the outbound request', () => {
    const decoded = openaiDialect.decodeRequest(
      chatRequest({ model: 'm', messages: [] }),
    );
    const { wire } = openaiDialect.encodeRequest(decoded);

    expect(wire.method).toBe('POST');
    expect(wire.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('emits a path with no base URL in it', () => {
    // A dialect never learns where the request is going; the transport prefixes
    // its own origin.
    const decoded = openaiDialect.decodeRequest(
      chatRequest({ model: 'm', messages: [] }),
    );
    const { wire } = openaiDialect.encodeRequest(decoded);

    expect(wire.path.startsWith('/')).toBe(true);
    expect(wire.path).not.toContain('http');
  });
});

describe('openai dialect — the full proxy loop', () => {
  it('carries a chat request out and a chat response back', () => {
    // Exactly the sequence Axium runs, with OpenAI on both ends.
    const inbound = chatRequest(loadFixture('openai', 'simple.request.json'));

    const decoded = openaiDialect.decodeRequest(inbound);
    const { wire, warnings } = openaiDialect.encodeRequest(decoded);
    expect(warnings).toEqual([]);
    // Byte-exact, because nothing had to be translated away.
    expect(wire.body).toEqual(inbound.body);

    const upstream = {
      status: 200,
      body: loadFixture('openai', 'simple.response.json'),
    };
    const ir = openaiDialect.decodeResponse(upstream, decoded);
    const outbound = openaiDialect.encodeResponse(ir, decoded);

    expect(outbound.status).toBe(200);
    expect((outbound.body as Record<string, unknown>).object).toBe(
      'chat.completion',
    );
    expect(generation(ir).output_text).toBe('Echo: Say hello in 3 words.');
  });

  it('answers on the surface the client used, not the one called upstream', () => {
    const responsesRequest = openaiDialect.decodeRequest({
      method: 'POST',
      path: '/v1/responses',
      body: { model: 'gpt-4o-mini', input: 'hi' },
    });

    // Upstream replied in the /responses shape...
    const ir = openaiDialect.decodeResponse(
      { status: 200, body: loadFixture('openai', 'responses-simple.response.json') },
      responsesRequest,
    );
    // ...and the client gets a `response` object, not a `chat.completion`.
    expect((openaiDialect.encodeResponse(ir, responsesRequest).body as any).object)
      .toBe('response');
  });

  it('turns an upstream error into a throw, then into a client error', () => {
    const decoded = openaiDialect.decodeRequest(
      chatRequest({ model: 'm', messages: [] }),
    );

    let wire;
    try {
      openaiDialect.decodeResponse(
        { status: 401, body: loadFixture('openai', 'auth-error.response.json') },
        decoded,
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) {
        expect(err.category).toBe('auth_error');
        wire = openaiDialect.encodeError(err);
      }
    }

    expect(wire?.status).toBe(401);
    expect((wire?.body as any).error.code).toBe('invalid_api_key');
  });

  it('reshapes a foreign error into OpenAI form', () => {
    // The point of encodeError: a Gemini failure reaching an OpenAI client still
    // matches what its SDK catches on.
    const wire = openaiDialect.encodeError(
      new HelixError({
        category: 'rate_limit',
        message: 'Resource has been exhausted.',
        provider: 'gemini',
        httpStatus: 429,
      }),
    );
    expect(wire.status).toBe(429);
    expect((wire.body as any).error.type).toBe('rate_limit_error');
  });
});

describe('openai dialect — declared gaps fail loudly', () => {
  it('translates a models response into the matching arm', () => {
    const op = openaiDialect.decodeRequest({
      method: 'GET',
      path: '/v1/models',
    });
    const decoded = openaiDialect.decodeResponse(
      { status: 200, body: loadFixture('openai', 'models-list.response.json') },
      op,
    );

    // The arm always matches the operation asked for, which is what lets a caller
    // narrow with `expectOperation` instead of inspecting the payload.
    expect(decoded.operation).toBe('models.list');
    if (decoded.operation !== 'models.list') return;

    expect(decoded.models.length).toBeGreaterThan(0);
    expect(decoded.models[0]).toMatchObject({
      object: 'model',
      owned_by: 'openai',
    });
    expect(decoded.models.map((m) => m.id)).toContain('gpt-4o-mini');
  });

  it('routes the files operations that need no body', () => {
    expect(
      openaiDialect.decodeRequest({ method: 'GET', path: '/v1/files' }),
    ).toMatchObject({ operation: 'files.list' });

    expect(
      openaiDialect.decodeRequest({ method: 'GET', path: '/v1/files/file-abc' }),
    ).toMatchObject({ operation: 'files.get', fileId: 'file-abc' });

    expect(
      openaiDialect.decodeRequest({
        method: 'DELETE',
        path: '/v1/files/file-abc',
      }),
    ).toMatchObject({ operation: 'files.delete', fileId: 'file-abc' });
  });

  it('decodes an upload body back into params', () => {
    // The inbound direction for a proxy: the caller parses the HTTP multipart with
    // its own framework and hands over a MultipartBody.
    const decoded = openaiDialect.decodeRequest({
      method: 'POST',
      path: '/v1/files',
      body: {
        kind: 'multipart',
        parts: [
          { name: 'purpose', value: 'user_data' },
          {
            name: 'file',
            value: new TextEncoder().encode('hi'),
            filename: 'note.txt',
            contentType: 'text/plain',
          },
        ],
      },
    });

    expect(decoded.operation).toBe('files.create');
    if (decoded.operation !== 'files.create') return;
    expect(decoded.file.filename).toBe('note.txt');
    expect(decoded.file.purpose).toBe('user_data');
    expect(decoded.file.mime_type).toBe('text/plain');
  });

  it('rejects an upload with no file part', () => {
    try {
      openaiDialect.decodeRequest({
        method: 'POST',
        path: '/v1/files',
        body: { kind: 'multipart', parts: [{ name: 'purpose', value: 'x' }] },
      });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) expect(err.category).toBe('invalid_request');
    }
  });

  it('still produces a terminal event for an empty stream', async () => {
    // A connection that opened and closed with nothing in it. The consumer gets a
    // response saying so rather than an iterable that ends silently.
    const op = openaiDialect.decodeRequest(
      chatRequest({ model: 'm', messages: [], stream: true }),
    );
    expect(op.operation === 'responses.create' && op.stream).toBe(true);

    const events = [];
    for await (const event of openaiDialect.decodeStream(
      (async function* () {})(),
      op,
    )) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('response.done');
    if (events[0]?.type !== 'response.done') return;
    expect(events[0].response.status).toBe('in_progress');
    expect(events[0].response.output_text).toBe('');
  });
});
