import { describe, it, expect } from 'vitest';
import { anthropicDialect } from '../../../../src/dialects/index.js';
import { isHelixError } from '../../../../src/core/index.js';
import type {
  DecodedRequest,
  HelixResponse,
  OutputReasoning,
  OutputToolCall,
} from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';
import { generation } from '../../../helpers/ir.js';

const op = (model = 'claude-haiku-5-5'): DecodedRequest =>
  anthropicDialect.decodeRequest({
    method: 'POST',
    path: '/v1/messages',
    body: { model, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
  });

const decode = (fixture: string): HelixResponse =>
  generation(
    anthropicDialect.decodeResponse(
      { status: 200, body: loadFixture('anthropic', fixture) },
      op(),
    ),
  );

describe('anthropic response — decode', () => {
  it('reads the captured simple response', () => {
    const res = decode('simple.response.json');

    expect(res.object).toBe('response');
    expect(res.id).toMatch(/^msg_/);
    expect(res.model).toBe('claude-haiku-5-5');
    expect(res.status).toBe('completed');
    expect(res.finish_reason).toBe('end_turn');
    expect(res.output_text).toBe('Echo: Say hello in 3 words.');
    // No timestamp on this wire, like Gemini.
    expect(res.created_at).toBeNull();
    expect(res.output[0]?.id).toBe(`${res.id}-0`);
    expect(res.usage).toEqual({
      input_tokens: 9,
      output_tokens: 7,
      total_tokens: 16,
    });
    expect(res.metadata.provider).toBe('anthropic');
  });

  it('derives tool_use from the parts, not from stop_reason (asymmetry 3)', () => {
    const res = decode('tool-roundtrip.response.json');

    expect(res.finish_reason).toBe('tool_use');
    expect(res.status).toBe('completed');
    const call = res.output[0]?.content[0] as OutputToolCall;
    expect(call).toEqual({
      type: 'tool_call',
      id: 'toolu_01A09q90qw90lq917835lq9',
      name: 'get_weather',
      arguments: { city: 'Paris', unit: 'celsius' },
    });

    // Even if the field lied.
    const lying = loadFixture('anthropic', 'tool-roundtrip.response.json');
    lying.stop_reason = 'end_turn';
    expect(
      generation(anthropicDialect.decodeResponse({ status: 200, body: lying }, op()))
        .finish_reason,
    ).toBe('tool_use');
  });

  it('reports truncation as incomplete', () => {
    const res = decode('truncated.response.json');
    expect(res.finish_reason).toBe('max_tokens');
    expect(res.status).toBe('incomplete');
    expect(res.output[0]?.status).toBe('incomplete');
  });

  it('turns stop_details.explanation into a refusal part (asymmetry 4)', () => {
    // No text in `content` at all — the explanation is the only words there are.
    const res = decode('refusal.response.json');

    expect(res.finish_reason).toBe('refusal');
    expect(res.output[0]?.content).toEqual([
      {
        type: 'refusal',
        refusal: "This request was declined because it conflicts with Anthropic's Usage Policy.",
      },
    ]);
    expect(res.output_text).toBe('');
  });

  it('reads thinking blocks with their signature and the thinking token count', () => {
    const res = decode('thinking.response.json');

    const [reasoning, text] = res.output[0]?.content ?? [];
    expect(reasoning).toEqual({
      type: 'reasoning',
      text: "The user wants the GCD of 1071 and 462; Euclid's algorithm gives 21.",
      signature: 'EqQBCgIYAhIM1gbcDa9GJwZA2b3hGgxBdjrkzLoky3dl1pkiMOYds',
    });
    expect(text).toEqual({ type: 'output_text', text: 'The GCD is 21.' });
    expect(res.output_text).toBe('The GCD is 21.');
    expect(res.usage.output_tokens_details).toEqual({ reasoning_tokens: 45 });
  });

  it('adds the cache counts into input_tokens (asymmetry 8, Anthropic style)', () => {
    const body = loadFixture('anthropic', 'simple.response.json');
    body.usage = {
      input_tokens: 50,
      cache_creation_input_tokens: 2000,
      cache_read_input_tokens: 3000,
      output_tokens: 10,
    };
    const res = generation(anthropicDialect.decodeResponse({ status: 200, body }, op()));

    expect(res.usage).toEqual({
      input_tokens: 5050,
      output_tokens: 10,
      total_tokens: 5060,
      input_tokens_details: { cached_tokens: 3000 },
    });
  });

  it('maps the two stop reasons the IR had no word for', () => {
    const body = loadFixture('anthropic', 'simple.response.json');

    body.stop_reason = 'model_context_window_exceeded';
    const exceeded = generation(anthropicDialect.decodeResponse({ status: 200, body }, op()));
    expect(exceeded.finish_reason).toBe('context_window_exceeded');
    expect(exceeded.status).toBe('incomplete');

    body.stop_reason = 'pause_turn';
    const paused = generation(anthropicDialect.decodeResponse({ status: 200, body }, op()));
    expect(paused.finish_reason).toBe('end_turn');
    expect(paused.status).toBe('incomplete');
    // The exact value survives where every provider extra does.
    expect((paused.metadata.raw as { stop_reason: string }).stop_reason).toBe('pause_turn');
  });

  it('falls back to the requested model when the body names none', () => {
    const body = loadFixture('anthropic', 'simple.response.json');
    delete body.model;
    expect(
      generation(anthropicDialect.decodeResponse({ status: 200, body }, op('claude-opus-5-5')))
        .model,
    ).toBe('claude-opus-5-5');
  });
});

describe('anthropic response — errors', () => {
  const error = (status: number, fixture: string) => {
    try {
      anthropicDialect.decodeResponse(
        { status, body: loadFixture('anthropic', fixture) },
        op(),
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      if (!isHelixError(err)) throw err;
      return err;
    }
    throw new Error('unreachable');
  };

  it('classifies the captured 401', () => {
    const err = error(401, 'auth-error.response.json');
    expect(err.category).toBe('auth_error');
    expect(err.httpStatus).toBe(401);
    expect(err.message).toBe('invalid x-api-key');
    expect(err.requestId).toMatch(/^req_/);
    expect(err.retryable).toBe(false);
  });

  it('classifies a 429 as a rate limit, retryable', () => {
    const err = error(429, 'rate-limit.error.json');
    expect(err.category).toBe('rate_limit');
    expect(err.retryable).toBe(true);
  });

  it('tells the spend cap apart from a throttle', () => {
    // Same type, same status, no retry-after: the opposite advice.
    try {
      anthropicDialect.decodeResponse(
        {
          status: 429,
          body: {
            type: 'error',
            error: {
              type: 'rate_limit_error',
              message: 'You have reached your API usage limits',
              details: { error_code: 'enforced_spend_limit_reached' },
            },
          },
        },
        op(),
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      if (!isHelixError(err)) throw err;
      expect(err.category).toBe('quota_exceeded');
      expect(err.retryable).toBe(false);
    }
  });

  it('treats 529 overloaded as a retryable server error', () => {
    try {
      anthropicDialect.decodeResponse(
        {
          status: 529,
          headers: { 'request-id': 'req_hdr' },
          body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
        },
        op(),
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      if (!isHelixError(err)) throw err;
      expect(err.category).toBe('server_error');
      expect(err.httpStatus).toBe(529);
      expect(err.retryable).toBe(true);
      // From the header when the body has none.
      expect(err.requestId).toBe('req_hdr');
    }
  });

  it('writes errors in the native envelope', () => {
    const err = error(401, 'auth-error.response.json');
    const wire = anthropicDialect.encodeError(err);

    expect(wire.status).toBe(401);
    expect(wire.body).toEqual({
      type: 'error',
      error: { type: 'authentication_error', message: 'invalid x-api-key' },
      request_id: err.requestId,
    });
  });
});

describe('anthropic response — encode', () => {
  it('round-trips its own fixtures', () => {
    for (const name of ['simple', 'tool-roundtrip', 'truncated', 'thinking'] as const) {
      const fixture = loadFixture('anthropic', `${name}.response.json`);
      const ir = anthropicDialect.decodeResponse({ status: 200, body: fixture }, op());
      const wire = anthropicDialect.encodeResponse(ir, op());
      const body = wire.body as Record<string, any>;

      expect(wire.status).toBe(200);
      expect(body.type).toBe('message');
      expect(body.id).toBe(fixture.id);
      expect(body.stop_reason).toBe(fixture.stop_reason);
      // Content blocks come back as they went in; the mock's `citations: null`
      // is the one field the IR does not carry.
      expect(body.content).toEqual(
        fixture.content.map((b: Record<string, unknown>) => {
          const { citations: _c, ...rest } = b;
          return rest;
        }),
      );
      expect(body.usage.input_tokens).toBe(fixture.usage.input_tokens);
      expect(body.usage.output_tokens).toBe(fixture.usage.output_tokens);
    }
  });

  it('writes a refusal as a stop reason with its explanation, not as content', () => {
    const fixture = loadFixture('anthropic', 'refusal.response.json');
    const ir = anthropicDialect.decodeResponse({ status: 200, body: fixture }, op());
    const body = anthropicDialect.encodeResponse(ir, op()).body as Record<string, any>;

    expect(body.content).toEqual([]);
    expect(body.stop_reason).toBe('refusal');
    expect(body.stop_details).toEqual({
      type: 'refusal',
      category: null,
      explanation: fixture.stop_details.explanation,
    });
  });

  it('writes a redacted reasoning part back as redacted_thinking', () => {
    const ir: HelixResponse = {
      ...decode('simple.response.json'),
      output: [
        {
          type: 'message',
          id: 'm',
          role: 'assistant',
          content: [
            { type: 'reasoning', signature: 'enc' } as OutputReasoning,
            { type: 'output_text', text: 'x' },
          ],
        },
      ],
    };
    const body = anthropicDialect.encodeResponse(
      { operation: 'responses.create', response: ir },
      op(),
    ).body as Record<string, any>;

    expect(body.content[0]).toEqual({ type: 'redacted_thinking', data: 'enc' });
  });

  it('serialises OpenAI-style string arguments into input', () => {
    const ir: HelixResponse = {
      ...decode('simple.response.json'),
      finish_reason: 'tool_use',
      output: [
        {
          type: 'message',
          id: 'm',
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              id: 'call_1',
              name: 'f',
              arguments: { a: 1 },
              raw_arguments: '{"a":1}',
            },
          ],
        },
      ],
    };
    const body = anthropicDialect.encodeResponse(
      { operation: 'responses.create', response: ir },
      op(),
    ).body as Record<string, any>;

    expect(body.content[0]).toEqual({ type: 'tool_use', id: 'call_1', name: 'f', input: { a: 1 } });
    expect(body.stop_reason).toBe('tool_use');
  });
});
