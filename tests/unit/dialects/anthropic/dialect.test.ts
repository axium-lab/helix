import { describe, it, expect } from 'vitest';
import { anthropicDialect, dialects } from '../../../../src/dialects/index.js';
import { isHelixError } from '../../../../src/core/index.js';
import type { DecodedRequest, WireRequest } from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';
import { generation } from '../../../helpers/ir.js';

/**
 * The Anthropic dialect end to end: registration, routing, the version header,
 * the stored-response refusal, and the full loop a proxy performs.
 */

const messagesRequest = (body: unknown): WireRequest => ({
  method: 'POST',
  path: '/v1/messages',
  body,
});

describe('anthropic dialect — assembly', () => {
  it('is registered, and the registry is complete', () => {
    expect(anthropicDialect.name).toBe('anthropic');
    expect(dialects.anthropic).toBe(anthropicDialect);
    expect(anthropicDialect.defaultSurface).toBe('anthropic.messages');
  });

  it('records the one surface it has', () => {
    expect(
      anthropicDialect.decodeRequest(messagesRequest({ model: 'm', max_tokens: 1, messages: [] })).source,
    ).toEqual({ dialect: 'anthropic', surface: 'anthropic.messages' });
  });

  it('throws not_found for a path it does not serve', () => {
    try {
      anthropicDialect.decodeRequest({ method: 'POST', path: '/v1/messages/count_tokens' });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err) && err.category).toBe('not_found');
      expect(isHelixError(err) && err.httpStatus).toBe(404);
    }
  });

  it('writes the version header on every outbound request', () => {
    const ops: DecodedRequest[] = [
      anthropicDialect.decodeRequest(messagesRequest({ model: 'm', max_tokens: 1, messages: [] })),
      anthropicDialect.decodeRequest({ method: 'GET', path: '/v1/models' }),
      anthropicDialect.decodeRequest({ method: 'GET', path: '/v1/models/claude-opus-5-5' }),
      anthropicDialect.decodeRequest({ method: 'GET', path: '/v1/files' }),
      anthropicDialect.decodeRequest({ method: 'DELETE', path: '/v1/files/file_1' }),
    ];
    for (const op of ops) {
      const { wire } = anthropicDialect.encodeRequest(op);
      expect(wire.headers?.['anthropic-version']).toBe('2023-06-01');
      expect(wire.path.startsWith('/v1/')).toBe(true);
      expect(wire.path).not.toContain('http');
    }
  });

  it('refuses the stored-response verbs as the caller\'s mistake', () => {
    for (const operation of ['responses.get', 'responses.cancel', 'responses.delete'] as const) {
      try {
        anthropicDialect.encodeRequest({
          operation,
          responseId: 'msg_1',
          source: { dialect: 'anthropic', surface: 'anthropic.messages' },
        });
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(isHelixError(err) && err.category).toBe('invalid_request');
        expect(isHelixError(err) && err.message).toMatch(/does not store/);
      }
    }
  });
});

describe('anthropic dialect — the full proxy loop', () => {
  it('carries a request out and a response back, Anthropic on both ends', () => {
    const inbound = messagesRequest(loadFixture('anthropic', 'simple.request.json'));

    const decoded = anthropicDialect.decodeRequest(inbound);
    const { wire, warnings } = anthropicDialect.encodeRequest(decoded);
    expect(warnings).toEqual([]);
    expect(wire.body).toEqual(inbound.body);

    const upstream = { status: 200, body: loadFixture('anthropic', 'simple.response.json') };
    const ir = anthropicDialect.decodeResponse(upstream, decoded);
    expect(generation(ir).output_text).toBe('Echo: Say hello in 3 words.');

    const outbound = anthropicDialect.encodeResponse(ir, decoded);
    expect(outbound.status).toBe(200);
    expect(outbound.body).toMatchObject({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'Echo: Say hello in 3 words.' }],
      stop_reason: 'end_turn',
    });
  });

  it('closes the failure path: a decode throw becomes a native error body', () => {
    let wire;
    try {
      anthropicDialect.decodeRequest(messagesRequest({ messages: [] }));
    } catch (err) {
      if (isHelixError(err)) wire = anthropicDialect.encodeError(err);
    }
    expect(wire?.status).toBe(400);
    expect(wire?.body).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } });
  });
});
