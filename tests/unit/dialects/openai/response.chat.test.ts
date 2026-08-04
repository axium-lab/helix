import { describe, it, expect } from 'vitest';
import {
  decodeChatResponse,
  encodeChatResponse,
} from '../../../../src/dialects/openai/response.chat.js';
import {
  decodeError,
  encodeError,
} from '../../../../src/dialects/openai/error.js';
import { HelixError } from '../../../../src/core/index.js';
import type { OutputToolCall } from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';

const wrap = (body: unknown, status = 200) => ({ status, body });

describe('openai chat response — decode', () => {
  it('maps a plain completion', () => {
    const wire = loadFixture('openai', 'simple.response.json');
    const ir = decodeChatResponse(wrap(wire));

    expect(ir.id).toBe(wire.id);
    expect(ir.model).toBe('gpt-4o-mini');
    expect(ir.status).toBe('completed');
    expect(ir.finish_reason).toBe('end_turn');
    expect(ir.output_text).toBe('Echo: Say hello in 3 words.');
    expect(ir.created_at).toBe(wire.created);
  });

  it('renames the usage fields (asymmetry 8)', () => {
    const wire = loadFixture('openai', 'simple.response.json');
    const ir = decodeChatResponse(wrap(wire));

    expect(ir.usage).toEqual({
      input_tokens: wire.usage.prompt_tokens,
      output_tokens: wire.usage.completion_tokens,
      total_tokens: wire.usage.total_tokens,
    });
  });

  it('keeps the raw payload for anything not normalised', () => {
    // system_fingerprint, annotations and logprobs have no IR field; they stay
    // reachable here rather than being lost.
    const wire = loadFixture('openai', 'simple.response.json');
    const ir = decodeChatResponse(wrap(wire));

    expect(ir.metadata.provider).toBe('openai');
    expect(ir.metadata.raw).toEqual(wire);
  });

  it('derives tool_use from the parts, not the field (asymmetry 3)', () => {
    const wire = loadFixture('openai', 'tool-roundtrip.response.json');
    const ir = decodeChatResponse(wrap(wire));

    expect(ir.finish_reason).toBe('tool_use');

    const call = ir.output[0]?.content[0] as OutputToolCall;
    expect(call.type).toBe('tool_call');
    expect(call.id).toBe('call_9RkT2mQ1');
    expect(call.arguments).toEqual({ city: 'Paris', unit: 'celsius' });
    expect(call.raw_arguments).toBe('{"city":"Paris","unit":"celsius"}');
    // No text in a tool-only turn.
    expect(ir.output_text).toBe('');
  });

  it('still reports tool_use when the provider says something else', () => {
    // The guard that makes OpenAI and Gemini agree: Gemini sends "STOP" for
    // exactly this response, so the field can never be the source of truth.
    const ir = decodeChatResponse(
      wrap({
        id: 'x',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'f', arguments: '{}' },
                },
              ],
            },
          },
        ],
      }),
    );
    expect(ir.finish_reason).toBe('tool_use');
  });

  it('corrects a refusal reported as a normal stop (asymmetry 4)', () => {
    const wire = loadFixture('openai', 'refusal.response.json');
    expect(wire.choices[0].finish_reason).toBe('stop');

    const ir = decodeChatResponse(wrap(wire));
    expect(ir.finish_reason).toBe('refusal');
    expect(ir.output[0]?.content[0]).toEqual({
      type: 'refusal',
      refusal: "I'm sorry, but I can't help with that request.",
    });
  });

  it('marks a truncated response incomplete', () => {
    const wire = loadFixture('openai', 'truncated.response.json');
    const ir = decodeChatResponse(wrap(wire));

    expect(ir.finish_reason).toBe('max_tokens');
    expect(ir.status).toBe('incomplete');
    expect(ir.output[0]?.status).toBe('incomplete');
  });

  it('gives every message a deterministic id', () => {
    // This surface sends no message ids, so one is derived — and it must be the
    // same every call, because dialects are pure.
    const wire = loadFixture('openai', 'simple.response.json');
    const a = decodeChatResponse(wrap(wire));
    const b = decodeChatResponse(wrap(wire));

    expect(a.output[0]?.id).toBe(b.output[0]?.id);
    expect(a.output[0]?.id).toContain(wire.id);
  });
});

describe('openai chat response — round trip', () => {
  it.each([
    'simple.response.json',
    'tool-roundtrip.response.json',
    'refusal.response.json',
    'truncated.response.json',
  ])('%s survives decode → encode for the fields the IR models', (name) => {
    const wire = loadFixture('openai', name);
    const encoded = encodeChatResponse(decodeChatResponse(wrap(wire)));
    const body = encoded.body as Record<string, any>;

    expect(encoded.status).toBe(200);
    expect(body.id).toBe(wire.id);
    expect(body.object).toBe('chat.completion');
    expect(body.created).toBe(wire.created);
    expect(body.model).toBe(wire.model);
    expect(body.choices[0].message.content).toEqual(
      wire.choices[0].message.content,
    );
    expect(body.choices[0].message.refusal).toEqual(
      wire.choices[0].message.refusal,
    );
    expect(body.choices[0].finish_reason).toBe(wire.choices[0].finish_reason);
    expect(body.usage.prompt_tokens).toBe(wire.usage.prompt_tokens);
    expect(body.usage.completion_tokens).toBe(wire.usage.completion_tokens);
  });

  it('reproduces tool calls with the original argument string', () => {
    const wire = loadFixture('openai', 'tool-roundtrip.response.json');
    const body = encodeChatResponse(decodeChatResponse(wrap(wire)))
      .body as Record<string, any>;

    expect(body.choices[0].message.tool_calls).toEqual(
      wire.choices[0].message.tool_calls,
    );
  });

  /**
   * Documents what is NOT preserved, so it is a known limitation rather than a
   * surprise. `HelixResponse` has no `passthrough` field (unlike `HelixRequest`),
   * so provider extras survive only inside `metadata.raw`.
   */
  it('drops response fields the IR does not model', () => {
    const wire = loadFixture('openai', 'tool-roundtrip.response.json');
    const ir = decodeChatResponse(wrap(wire));
    const body = encodeChatResponse(ir).body as Record<string, any>;

    expect(wire.system_fingerprint).toBe('fp_llm_mock');
    expect(body.system_fingerprint).toBeUndefined();
    expect(wire.usage.completion_tokens_details.accepted_prediction_tokens).toBe(0);
    expect(body.usage.completion_tokens_details?.accepted_prediction_tokens)
      .toBeUndefined();

    // But nothing is truly lost while the raw payload is carried.
    expect((ir.metadata.raw as Record<string, unknown>).system_fingerprint).toBe(
      'fp_llm_mock',
    );
  });
});

describe('openai error — decode', () => {
  it('classifies a 401 by status, not by its misleading type', () => {
    // The captured fixture says type: "invalid_request_error" for a bad key, so
    // trusting `type` would file an auth failure as a bad request.
    const wire = loadFixture('openai', 'auth-error.response.json');
    expect(wire.error.type).toBe('invalid_request_error');

    const err = decodeError({ status: 401, body: wire });
    expect(err.category).toBe('auth_error');
    expect(err.httpStatus).toBe(401);
    expect(err.retryable).toBe(false);
  });

  it('classifies a 429 as a retryable rate limit', () => {
    const wire = loadFixture('openai', 'rate-limit.error.json');
    const err = decodeError({ status: 429, body: wire });

    expect(err.category).toBe('rate_limit');
    expect(err.retryable).toBe(true);
    expect(err.message).toContain('Rate limit reached');
    expect(err.meta).toEqual(wire);
  });

  it('separates an exhausted quota from throttling on the same status', () => {
    const err = decodeError({
      status: 429,
      body: { error: { message: 'You exceeded your quota', code: 'insufficient_quota' } },
    });
    expect(err.category).toBe('quota_exceeded');
    expect(err.retryable).toBe(false);
  });

  it('picks up the request id from either header spelling', () => {
    expect(
      decodeError({ status: 500, body: {}, headers: { 'x-request-id': 'req_1' } })
        .requestId,
    ).toBe('req_1');
  });

  it('copes with a body that is not an error envelope', () => {
    const err = decodeError({ status: 503, body: '<html>gateway</html>' });
    expect(err.category).toBe('server_error');
    expect(err.message).toContain('503');
  });
});

describe('openai error — encode', () => {
  it('produces OpenAI-shaped errors so client SDKs still catch them', () => {
    const err = new HelixError({
      category: 'rate_limit',
      message: 'Slow down.',
      provider: 'gemini',
      httpStatus: 429,
    });
    const wire = encodeError(err);

    expect(wire.status).toBe(429);
    expect(wire.body).toEqual({
      error: {
        message: 'Slow down.',
        type: 'rate_limit_error',
        param: null,
        code: 'rate_limit_exceeded',
      },
    });
  });

  it('turns a transport failure into a 502 the client can read', () => {
    // Nothing reached upstream, and there is no provider body to forward — but
    // the client still gets a well-formed OpenAI error.
    const wire = encodeError(
      new HelixError({
        category: 'connection_error',
        message: 'getaddrinfo ENOTFOUND',
        provider: 'gemini',
      }),
    );
    expect(wire.status).toBe(502);
    expect((wire.body as Record<string, any>).error.type).toBe('server_error');
  });

  it('round-trips a category through encode → decode', () => {
    for (const category of ['auth_error', 'rate_limit', 'quota_exceeded', 'not_found'] as const) {
      const original = new HelixError({
        category,
        message: 'x',
        provider: 'openai',
      });
      const back = decodeError(encodeError(original));
      expect(back.category).toBe(category);
      expect(back.httpStatus).toBe(original.httpStatus);
    }
  });
});
