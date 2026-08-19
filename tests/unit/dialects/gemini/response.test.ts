import { describe, it, expect } from 'vitest';
import {
  decodeGenerateResponse,
  encodeGenerateResponse,
} from '../../../../src/dialects/gemini/response.js';
import {
  decodeError,
  encodeError,
} from '../../../../src/dialects/gemini/error.js';
import { decodeChatResponse } from '../../../../src/dialects/openai/response.chat.js';
import { HelixError } from '../../../../src/core/index.js';
import type { OutputToolCall } from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';

const wrap = (body: unknown, status = 200) => ({ status, body });
const MODEL = 'gemini-3.6-flash';

describe('gemini response — decode', () => {
  it('maps a plain completion', () => {
    const wire = loadFixture('gemini', 'simple.response.json');
    const ir = decodeGenerateResponse(wrap(wire), MODEL);

    expect(ir.id).toBe(wire.responseId);
    expect(ir.model).toBe('gemini-3.6-flash');
    expect(ir.status).toBe('completed');
    expect(ir.finish_reason).toBe('end_turn');
    expect(ir.output_text).toBe('Echo: Say hello in 3 words.');
  });

  it('has no timestamp, which is why created_at is nullable', () => {
    const wire = loadFixture('gemini', 'simple.response.json');
    expect(wire.created).toBeUndefined();
    expect(decodeGenerateResponse(wrap(wire), MODEL).created_at).toBeNull();
  });

  it('falls back to the requested model when modelVersion is absent', () => {
    // The body has no other trace of which model answered.
    const ir = decodeGenerateResponse(
      wrap({ candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }] }),
      MODEL,
    );
    expect(ir.model).toBe(MODEL);
  });

  it('renames the usage fields (asymmetry 8)', () => {
    const wire = loadFixture('gemini', 'simple.response.json');
    const ir = decodeGenerateResponse(wrap(wire), MODEL);

    expect(ir.usage).toEqual({
      input_tokens: wire.usageMetadata.promptTokenCount,
      output_tokens: wire.usageMetadata.candidatesTokenCount,
      total_tokens: wire.usageMetadata.totalTokenCount,
    });
  });

  it('reads a reasoning part off the thought flag', () => {
    // Gemini marks reasoning by flagging a text part, not with a separate field.
    const ir = decodeGenerateResponse(
      wrap({
        candidates: [
          {
            content: {
              parts: [
                { text: 'Considering.', thought: true, thoughtSignature: 'sig' },
                { text: 'Answer.' },
              ],
              role: 'model',
            },
            finishReason: 'STOP',
          },
        ],
      }),
      MODEL,
    );

    expect(ir.output[0]?.content[0]).toEqual({
      type: 'reasoning',
      text: 'Considering.',
      signature: 'sig',
    });
    // Reasoning text is not part of the answer.
    expect(ir.output_text).toBe('Answer.');
  });
});

describe('gemini response — the STOP that means tool_use (asymmetry 3)', () => {
  const wire = loadFixture('gemini', 'tool-roundtrip.response.json');

  it('confirms the wire says STOP', () => {
    expect(wire.candidates[0].finishReason).toBe('STOP');
  });

  it('reports tool_use anyway, derived from the parts', () => {
    const ir = decodeGenerateResponse(wrap(wire), MODEL);
    expect(ir.finish_reason).toBe('tool_use');

    const call = ir.output[0]?.content[0] as OutputToolCall;
    expect(call.name).toBe('get_weather');
    expect(call.arguments).toEqual({ city: 'Paris', unit: 'celsius' });
    // Nothing verbatim to keep: the wire sent an object.
    expect(call.raw_arguments).toBeUndefined();
  });

  it('synthesises a call id deterministically', () => {
    expect(wire.candidates[0].content.parts[0].functionCall.id).toBeUndefined();

    const a = decodeGenerateResponse(wrap(wire), MODEL);
    const b = decodeGenerateResponse(wrap(wire), MODEL);
    expect((a.output[0]?.content[0] as OutputToolCall).id).toBeTruthy();
    expect(a).toEqual(b);
  });

  it('agrees with the OpenAI dialect on the same event', () => {
    // The point of the whole exercise: two providers describing one event with
    // different fields, and one IR.
    const fromGemini = decodeGenerateResponse(wrap(wire), MODEL);
    const fromOpenAI = decodeChatResponse(
      wrap(loadFixture('openai', 'tool-roundtrip.response.json')),
    );

    expect(fromGemini.finish_reason).toBe(fromOpenAI.finish_reason);

    const g = fromGemini.output[0]?.content[0] as OutputToolCall;
    const o = fromOpenAI.output[0]?.content[0] as OutputToolCall;
    expect(g.name).toBe(o.name);
    expect(g.arguments).toEqual(o.arguments);
  });
});

describe('gemini response — the contentless refusal (asymmetry 4)', () => {
  const wire = loadFixture('gemini', 'refusal.response.json');

  it('confirms the candidate has no content key at all', () => {
    expect(wire.candidates[0].content).toBeUndefined();
    expect(wire.candidates[0].finishReason).toBe('SAFETY');
  });

  it('produces an empty output with the reason in finish_reason', () => {
    const ir = decodeGenerateResponse(wrap(wire), MODEL);

    // There is nothing to put in `output` — and this is a valid response, not an
    // error. An IR requiring a refusal part could not express it.
    expect(ir.output).toEqual([]);
    expect(ir.output_text).toBe('');
    // Platform blocking, not the model declining.
    expect(ir.finish_reason).toBe('content_filter');
    expect(ir.status).toBe('incomplete');
  });

  it('defaults the missing output token count to 0', () => {
    expect(wire.usageMetadata.candidatesTokenCount).toBeUndefined();
    expect(decodeGenerateResponse(wrap(wire), MODEL).usage.output_tokens).toBe(0);
  });

  it('keeps the safety ratings reachable in the raw payload', () => {
    const ir = decodeGenerateResponse(wrap(wire), MODEL);
    const raw = ir.metadata.raw as Record<string, any>;
    expect(raw.candidates[0].safetyRatings[0].blocked).toBe(true);
  });
});

describe('gemini response — round trip', () => {
  it.each([
    'simple.response.json',
    'tool-roundtrip.response.json',
    'truncated.response.json',
  ])('%s preserves the fields the IR models', (name) => {
    const wire = loadFixture('gemini', name);
    const body = encodeGenerateResponse(
      decodeGenerateResponse(wrap(wire), MODEL),
    ).body as Record<string, any>;

    expect(body.modelVersion).toBe(wire.modelVersion);
    expect(body.responseId).toBe(wire.responseId);
    expect(body.candidates[0].content.parts).toEqual(
      wire.candidates[0].content.parts,
    );
    expect(body.candidates[0].content.role).toBe('model');
    expect(body.candidates[0].finishReason).toBe(
      wire.candidates[0].finishReason,
    );
    expect(body.usageMetadata.promptTokenCount).toBe(
      wire.usageMetadata.promptTokenCount,
    );
  });

  it('carries toolUsePromptTokenCount both ways', () => {
    // Hand-written: none of the captured payloads used a tool, and this is the one
    // usage field whose only home in the IR is `input_tokens_details`, so a round
    // trip is the only thing that proves the return leg emits it again.
    const wire = {
      candidates: [
        { content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' },
      ],
      usageMetadata: {
        promptTokenCount: 5,
        candidatesTokenCount: 4,
        totalTokenCount: 16,
        toolUsePromptTokenCount: 7,
      },
    };

    const ir = decodeGenerateResponse(wrap(wire), MODEL);
    expect(ir.usage.input_tokens_details).toEqual({ tool_use_tokens: 7 });

    const body = encodeGenerateResponse(ir).body as Record<string, any>;
    expect(body.usageMetadata.toolUsePromptTokenCount).toBe(7);
  });

  it('re-emits STOP for a tool call, losing nothing', () => {
    // Encoding cannot say `tool_use`, because Gemini has no such value — but the
    // functionCall part remains, so decode can derive it again.
    const wire = loadFixture('gemini', 'tool-roundtrip.response.json');
    const ir = decodeGenerateResponse(wrap(wire), MODEL);
    const body = encodeGenerateResponse(ir).body as Record<string, any>;

    expect(body.candidates[0].finishReason).toBe('STOP');
    expect(decodeGenerateResponse(wrap(body), MODEL).finish_reason).toBe(
      'tool_use',
    );
  });

  it('maps truncation to MAX_TOKENS', () => {
    const wire = loadFixture('gemini', 'truncated.response.json');
    const ir = decodeGenerateResponse(wrap(wire), MODEL);

    expect(ir.finish_reason).toBe('max_tokens');
    expect(ir.status).toBe('incomplete');
    expect(
      (encodeGenerateResponse(ir).body as any).candidates[0].finishReason,
    ).toBe('MAX_TOKENS');
  });
});

describe('gemini error — decode', () => {
  it('sees an auth failure hidden in a 400 INVALID_ARGUMENT', () => {
    // The trap: Google reports a bad API key as HTTP 400 with
    // status INVALID_ARGUMENT. Only `details[].reason` reveals the truth, and
    // without reading it a caller would be told to fix its request instead of
    // its credentials.
    const wire = loadFixture('gemini', 'auth-error.response.json');
    expect(wire.error.code).toBe(400);
    expect(wire.error.status).toBe('INVALID_ARGUMENT');
    expect(wire.error.details[0].reason).toBe('API_KEY_INVALID');

    const err = decodeError({ status: 400, body: wire });
    expect(err.category).toBe('auth_error');
    expect(err.retryable).toBe(false);
  });

  it('separates throttling from an exhausted quota on the same status', () => {
    // Both are RESOURCE_EXHAUSTED. A RetryInfo detail means Google is telling us
    // when to come back, so it is a rate limit.
    const wire = loadFixture('gemini', 'rate-limit.error.json');
    expect(wire.error.status).toBe('RESOURCE_EXHAUSTED');
    expect(wire.error.details.some((d: any) => d['@type'].endsWith('RetryInfo')))
      .toBe(true);

    const throttled = decodeError({ status: 429, body: wire });
    expect(throttled.category).toBe('rate_limit');
    expect(throttled.retryable).toBe(true);

    const exhausted = decodeError({
      status: 429,
      body: {
        error: {
          code: 429,
          message: 'Quota exceeded.',
          status: 'RESOURCE_EXHAUSTED',
          details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure' }],
        },
      },
    });
    expect(exhausted.category).toBe('quota_exceeded');
    expect(exhausted.retryable).toBe(false);
  });

  it('maps the canonical status names', () => {
    const cases = {
      UNAUTHENTICATED: 'auth_error',
      PERMISSION_DENIED: 'permission_denied',
      NOT_FOUND: 'not_found',
      DEADLINE_EXCEEDED: 'timeout',
      UNAVAILABLE: 'server_error',
      INTERNAL: 'server_error',
    } as const;

    for (const [status, category] of Object.entries(cases)) {
      const err = decodeError({
        status: 500,
        body: { error: { code: 500, message: 'x', status } },
      });
      expect(err.category, status).toBe(category);
    }
  });

  it('copes with a body that is not an error envelope', () => {
    const err = decodeError({ status: 503, body: 'Service Unavailable' });
    expect(err.category).toBe('server_error');
    expect(err.message).toContain('503');
  });
});

describe('gemini error — encode', () => {
  it('produces a Google-shaped error', () => {
    const wire = encodeError(
      new HelixError({
        category: 'rate_limit',
        message: 'Slow down.',
        provider: 'openai',
        httpStatus: 429,
      }),
    );

    expect(wire.status).toBe(429);
    expect(wire.body).toEqual({
      error: { code: 429, message: 'Slow down.', status: 'RESOURCE_EXHAUSTED' },
    });
  });

  it('round-trips a category through encode → decode', () => {
    for (const category of ['auth_error', 'permission_denied', 'not_found', 'timeout'] as const) {
      const original = new HelixError({
        category,
        message: 'x',
        provider: 'gemini',
      });
      expect(decodeError(encodeError(original)).category).toBe(category);
    }
  });
});

describe('gemini response — the thoughtSignature on a tool call', () => {
  /**
   * The defect this fixes: Gemini 3.x requires the signature back when the call is
   * replayed, and answers `400 Function call is missing a thought_signature` without
   * it. Measured against `gemini-3.6-flash` on 2026-08-10 — the signature is
   * necessary and sufficient; the `id` makes no difference.
   */
  it('reads it off the part, not off functionCall', () => {
    // The reason it used to be missed: every other field in that branch comes from
    // one level deeper, inside `functionCall`.
    const res = decodeGenerateResponse(
      wrap({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: { name: 'get_weather', args: { city: 'Paris' } },
                  thoughtSignature: 'sig-abc',
                },
              ],
            },
            finishReason: 'STOP',
            index: 0,
          },
        ],
      }),
      MODEL,
    );

    const call = res.output[0]?.content[0];
    expect(call).toMatchObject({ type: 'tool_call', signature: 'sig-abc' });
  });

  it('leaves signature absent when the wire carries none', () => {
    // Never synthesised: an invented signature would be rejected, and a missing one
    // is a legitimate state for an older model.
    const res = decodeGenerateResponse(
      wrap({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ functionCall: { name: 'f', args: {} } }],
            },
            finishReason: 'STOP',
            index: 0,
          },
        ],
      }),
      MODEL,
    );

    expect(res.output[0]?.content[0]).not.toHaveProperty('signature');
  });

  it('does not confuse it with a reasoning signature', () => {
    // Both branches read the same wire key; they must fill different IR parts.
    const res = decodeGenerateResponse(
      wrap({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: 'Thinking.', thought: true, thoughtSignature: 'sig-think' },
                {
                  functionCall: { name: 'f', args: {} },
                  thoughtSignature: 'sig-call',
                },
              ],
            },
            finishReason: 'STOP',
            index: 0,
          },
        ],
      }),
      MODEL,
    );

    expect(res.output[0]?.content).toEqual([
      { type: 'reasoning', text: 'Thinking.', signature: 'sig-think' },
      expect.objectContaining({ type: 'tool_call', signature: 'sig-call' }),
    ]);
  });

  it('writes it back as a sibling of functionCall', () => {
    const wire = loadFixture('gemini', 'tool-roundtrip.response.json');
    const body = encodeGenerateResponse(
      decodeGenerateResponse(wrap(wire), MODEL),
    ).body as Record<string, any>;

    const part = body.candidates[0].content.parts[0];
    // Beside `functionCall`, not inside it — which is where the API puts it.
    expect(part.thoughtSignature).toBe(wire.candidates[0].content.parts[0].thoughtSignature);
    expect(part.functionCall.thoughtSignature).toBeUndefined();
  });
});
