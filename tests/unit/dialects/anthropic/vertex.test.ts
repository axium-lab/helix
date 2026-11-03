import { describe, it, expect } from 'vitest';
import { anthropicDialect } from '../../../../src/dialects/index.js';
import { isHelixError } from '../../../../src/core/index.js';
import type { DecodedRequest, WireRequest } from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';
import { sseFixture } from '../../../helpers/sse-fixture.js';

/**
 * The Vertex surface of the Messages wire: the same request with the model in
 * the URL, the version in the body and streaming chosen by the verb. The
 * response and the stream are untouched, which these tests also pin down —
 * a Vertex-sourced request decodes through the very same code.
 */

const PROMPT: DecodedRequest = {
  operation: 'responses.create',
  stream: false,
  request: {
    model: 'claude-haiku-5-5',
    max_output_tokens: 16,
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
  },
  source: { dialect: 'openai', surface: 'openai.chat' },
};

const VERTEX_URL = '/v1/models/claude-haiku-5-5:rawPredict';

const vertexRequest = (body: unknown, path = VERTEX_URL): WireRequest => ({
  method: 'POST',
  path,
  body,
});

describe('anthropic.vertex — encoding', () => {
  it('is opt-in: without the option nothing moves', () => {
    const { wire } = anthropicDialect.encodeRequest(PROMPT);
    expect(wire.path).toBe('/v1/messages');
    expect(wire.headers?.['anthropic-version']).toBe('2023-06-01');
    expect(wire.body).toMatchObject({ model: 'claude-haiku-5-5' });
  });

  it('moves the model into the URL and the version into the body', () => {
    const { wire, warnings } = anthropicDialect.encodeRequest(PROMPT, {
      surface: 'anthropic.vertex',
    });

    expect(wire.method).toBe('POST');
    expect(wire.path).toBe(VERTEX_URL);
    expect(wire.body).toMatchObject({
      anthropic_version: 'vertex-2023-10-16',
      max_tokens: 16,
      // The encoder's own shortcut: one text part travels as a string.
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect((wire.body as Record<string, unknown>).model).toBeUndefined();
    // The version is a body field here; a header would be a stray from the
    // default surface.
    expect(wire.headers).toEqual({ 'content-type': 'application/json' });
    expect(warnings).toEqual([]);
  });

  it('streams by verb, and keeps the flag the SDK also sends', () => {
    const { wire } = anthropicDialect.encodeRequest(
      { ...PROMPT, stream: true },
      { surface: 'anthropic.vertex' },
    );
    expect(wire.path).toBe('/v1/models/claude-haiku-5-5:streamRawPredict');
    expect(wire.body).toMatchObject({ stream: true });
  });

  it('URL-encodes a snapshot model id and keeps the colon for the verb', () => {
    const { wire } = anthropicDialect.encodeRequest(
      { ...PROMPT, request: { ...PROMPT.request, model: 'claude-haiku-4-5@20251001' } },
      { surface: 'anthropic.vertex' },
    );
    expect(wire.path).toBe('/v1/models/claude-haiku-4-5%4020251001:rawPredict');
  });

  it('lets passthrough pick the newer version instead of overwriting it', () => {
    const { wire } = anthropicDialect.encodeRequest(
      { ...PROMPT, request: { ...PROMPT.request, passthrough: { anthropic_version: '2026-10-21' } } },
      { surface: 'anthropic.vertex' },
    );
    expect(wire.body).toMatchObject({ anthropic_version: '2026-10-21' });
  });

  it('ignores a surface that belongs to another dialect', () => {
    // One EncodeOptions shared across a fan-out: Gemini's preference is not ours.
    const { wire } = anthropicDialect.encodeRequest(PROMPT, { surface: 'gemini.interactions' });
    expect(wire.path).toBe('/v1/messages');
  });

  it('can be forced back to /v1/messages for a request that arrived on Vertex', () => {
    const arrived = anthropicDialect.decodeRequest(
      vertexRequest({ anthropic_version: 'vertex-2023-10-16', max_tokens: 1, messages: [] }),
    );
    expect(anthropicDialect.encodeRequest(arrived).wire.path).toBe(VERTEX_URL);
    expect(
      anthropicDialect.encodeRequest(arrived, { surface: 'anthropic.messages' }).wire.path,
    ).toBe('/v1/messages');
  });
});

describe('anthropic.vertex — decoding a request', () => {
  it('takes the model and the streaming flag from the path', () => {
    const op = anthropicDialect.decodeRequest(
      vertexRequest(
        { anthropic_version: 'vertex-2023-10-16', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
        '/v1/models/claude-opus-5-5:streamRawPredict',
      ),
    );

    expect(op.operation).toBe('responses.create');
    expect(op.source).toEqual({ dialect: 'anthropic', surface: 'anthropic.vertex' });
    if (op.operation !== 'responses.create') return;
    expect(op.stream).toBe(true);
    expect(op.request.model).toBe('claude-opus-5-5');
    expect(op.request.max_output_tokens).toBe(8);
    // The version is not a request parameter, so it does not survive as passthrough.
    expect(op.request.passthrough?.anthropic_version).toBeUndefined();
  });

  it('refuses a body whose model disagrees with the URL', () => {
    try {
      anthropicDialect.decodeRequest(
        vertexRequest({ model: 'claude-sonnet-5-5', max_tokens: 1, messages: [] }),
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err) && err.category).toBe('invalid_request');
      expect(isHelixError(err) && err.message).toContain('claude-sonnet-5-5');
    }
  });

  it('tolerates a body model that merely repeats the URL', () => {
    const op = anthropicDialect.decodeRequest(
      vertexRequest({ model: 'claude-haiku-5-5', max_tokens: 1, messages: [] }),
    );
    expect(op.operation === 'responses.create' && op.request.model).toBe('claude-haiku-5-5');
  });

  it('round-trips exactly on a same-surface translation', () => {
    const inbound = {
      anthropic_version: 'vertex-2023-10-16',
      max_tokens: 32,
      system: 'Be brief.',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    };
    const op = anthropicDialect.decodeRequest(
      vertexRequest(inbound, '/v1/models/claude-haiku-5-5:streamRawPredict'),
    );
    const { wire } = anthropicDialect.encodeRequest(op);
    expect(wire.path).toBe('/v1/models/claude-haiku-5-5:streamRawPredict');
    expect(wire.body).toEqual(inbound);
  });
});

describe('anthropic.vertex — the reply is the Messages reply', () => {
  const op = (): DecodedRequest =>
    anthropicDialect.decodeRequest(
      vertexRequest({ max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    );

  it('decodes a non-streaming response through the unmodified decoder', () => {
    const res = anthropicDialect.decodeResponse(
      { status: 200, headers: {}, body: loadFixture('anthropic', 'simple.response.json') },
      op(),
    );
    expect(res.operation).toBe('responses.create');
    if (res.operation !== 'responses.create') return;
    expect(res.response.output_text.length).toBeGreaterThan(0);
    expect(res.response.metadata.provider).toBe('anthropic');
  });

  it('decodes a stream through the unmodified decoder', async () => {
    const types: string[] = [];
    for await (const event of anthropicDialect.decodeStream(
      sseFixture('anthropic', 'stream.sse.txt'),
      op(),
    )) {
      types.push(event.type);
    }
    expect(types[0]).toBe('response.start');
    expect(types[types.length - 1]).toBe('response.done');
  });

  it('answers a Vertex-sourced client with a plain message object', () => {
    const decoded = anthropicDialect.decodeResponse(
      { status: 200, headers: {}, body: loadFixture('anthropic', 'simple.response.json') },
      op(),
    );
    const wire = anthropicDialect.encodeResponse(decoded, op());
    expect(wire.status).toBe(200);
    expect(wire.body).toMatchObject({ type: 'message', role: 'assistant' });
  });
});
