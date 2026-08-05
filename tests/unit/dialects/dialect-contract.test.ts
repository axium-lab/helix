import { describe, it, expect } from 'vitest';
import {
  HelixError,
  isHelixError,
  HelixObject,
  expectOperation,
} from '../../../src/core/index.js';
import type {
  DecodedRequest,
  DecodedResponse,
  HelixEvent,
  WireRequest,
  WireResponse,
} from '../../../src/core/index.js';
import type { Dialect } from '../../../src/dialects/index.js';

/**
 * Contract check for the `Dialect` interface.
 *
 * No real dialect exists yet, so this does the one thing worth doing at this
 * stage: proves the interface is implementable as written, and that the failure
 * path closes — a `decodeRequest` throw can be turned into a wire response by
 * `encodeError` without any extra machinery.
 *
 * The stub below is intentionally the smallest thing that satisfies the type. If
 * the interface ever demands something impure or asynchronous, this stops
 * compiling.
 */

const stub: Dialect = {
  name: 'openai',
  defaultSurface: 'openai.chat',

  decodeRequest(req: WireRequest): DecodedRequest {
    if (req.path !== '/v1/chat/completions') {
      throw new HelixError({
        category: 'not_found',
        message: `Unknown request URL: ${req.method} ${req.path}`,
        provider: 'openai',
      });
    }
    return {
      operation: 'responses.create',
      stream: false,
      request: { model: 'stub', input: [] },
      source: { dialect: 'openai', surface: 'openai.chat' },
    };
  },

  encodeRequest(op) {
    return {
      wire: {
        method: 'POST',
        path: '/v1/chat/completions',
        body: op.operation === 'responses.create' ? op.request : undefined,
      },
      warnings: [],
    };
  },

  decodeResponse(_res: WireResponse, op: DecodedRequest): DecodedResponse {
    return {
      operation: 'responses.create',
      response: {
        id: 'resp_stub',
        object: HelixObject.Response,
        created_at: null,
        completed_at: null,
        status: 'completed',
        finish_reason: 'end_turn',
        error: null,
        model: op.operation === 'responses.create' ? op.request.model : '',
        output: [],
        output_text: '',
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        metadata: { provider: 'openai', raw: null },
      },
    };
  },

  encodeResponse(res, op): WireResponse {
    const { response } = expectOperation(res, 'responses.create');
    // The surface decides the shape — this is the whole reason `op` is a param.
    const body =
      op.source.surface === 'openai.chat'
        ? { object: 'chat.completion', id: response.id }
        : { object: 'response', id: response.id };
    return { status: 200, body };
  },

  async *decodeStream(): AsyncIterable<HelixEvent> {
    // Deliberately empty: exercising streams is phase 16+.
  },

  async *encodeStream(): AsyncIterable<Uint8Array> {},

  encodeError(err: HelixError): WireResponse {
    return {
      status: err.httpStatus,
      body: { error: { message: err.message, type: err.category } },
    };
  },
};

describe('Dialect contract', () => {
  it('is implementable with pure synchronous functions', () => {
    // Nothing here is async, so a dialect can be tested without awaiting.
    expect(stub.name).toBe('openai');
    expect(stub.decodeRequest).toBeTypeOf('function');
    expect(stub.encodeError).toBeTypeOf('function');
  });

  it('is deterministic: same input, same output', () => {
    const req: WireRequest = { method: 'POST', path: '/v1/chat/completions' };
    expect(stub.decodeRequest(req)).toEqual(stub.decodeRequest(req));
  });

  it('throws HelixError for an unrecognised path', () => {
    const req: WireRequest = { method: 'GET', path: '/v1/embeddings' };
    try {
      stub.decodeRequest(req);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) expect(err.category).toBe('not_found');
    }
  });

  it('closes the failure path: a decode throw becomes a wire response', () => {
    // This is the flow a proxy uses. No extra machinery needed: the error a
    // dialect throws is the error a dialect can encode.
    let wire: WireResponse | undefined;
    try {
      stub.decodeRequest({ method: 'GET', path: '/nope' });
    } catch (err) {
      if (isHelixError(err)) wire = stub.encodeError(err);
    }

    expect(wire?.status).toBe(404);
    expect(wire?.body).toMatchObject({ error: { type: 'not_found' } });
  });

  it('picks the response shape from the source surface', () => {
    const chat = stub.decodeRequest({
      method: 'POST',
      path: '/v1/chat/completions',
    });
    const ir = stub.decodeResponse({ status: 200, body: {} }, chat);

    // Came in on chat/completions, so it must go out as chat.completion...
    expect(stub.encodeResponse(ir, chat).body).toMatchObject({
      object: 'chat.completion',
    });

    // ...and the same IR goes out as a `response` for the other surface.
    const responses: DecodedRequest = {
      ...chat,
      source: { dialect: 'openai', surface: 'openai.responses' },
    };
    expect(stub.encodeResponse(ir, responses).body).toMatchObject({
      object: 'response',
    });
  });
});
