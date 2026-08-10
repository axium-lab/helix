import { describe, it, expect } from 'vitest';
import {
  decodeGenerateBody,
  encodeGenerateBody,
} from '../../../../src/dialects/gemini/request.js';
import { decodeChatBody } from '../../../../src/dialects/openai/request.chat.js';
import { isHelixError } from '../../../../src/core/index.js';
import type {
  InputToolCall,
  InputToolResult,
} from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';

describe('gemini request — decode', () => {
  it('takes systemInstruction from its own field (asymmetry 6)', () => {
    const wire = loadFixture('gemini', 'simple.request.json');
    const request = decodeGenerateBody(wire, 'gemini-3.6-flash');

    expect(request.instructions).toBe('Be concise.');
    expect(request.input).toHaveLength(1);
  });

  it('takes the model from the URI, since the body has none (asymmetry 7)', () => {
    const wire = loadFixture('gemini', 'simple.request.json');
    expect(wire.model).toBeUndefined();

    expect(decodeGenerateBody(wire, 'gemini-3.6-flash').model).toBe(
      'gemini-3.6-flash',
    );
  });

  it('unwraps generationConfig into flat IR fields', () => {
    const request = decodeGenerateBody(
      {
        contents: [],
        generationConfig: {
          temperature: 0.4,
          topP: 0.9,
          topK: 40,
          maxOutputTokens: 256,
          stopSequences: ['END'],
          candidateCount: 2,
          seed: 7,
        },
      },
      'm',
    );

    expect(request.temperature).toBe(0.4);
    expect(request.top_p).toBe(0.9);
    // top_k exists on Gemini and not on OpenAI — the IR is a superset of both.
    expect(request.top_k).toBe(40);
    expect(request.max_output_tokens).toBe(256);
    expect(request.stop).toEqual(['END']);
    expect(request.n).toBe(2);
    expect(request.seed).toBe(7);
  });

  it('keeps safetySettings and cachedContent in passthrough', () => {
    const request = decodeGenerateBody(
      {
        contents: [],
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
        ],
        cachedContent: 'cachedContents/abc',
      },
      'm',
    );
    expect(request.passthrough).toEqual({
      safetySettings: [
        { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
      ],
      cachedContent: 'cachedContents/abc',
    });
  });

  it('maps thinkingBudget to a reasoning token budget', () => {
    const request = decodeGenerateBody(
      { contents: [], generationConfig: { thinkingConfig: { thinkingBudget: 1024 } } },
      'm',
    );
    expect(request.reasoning).toEqual({ max_tokens: 1024 });
  });

  it('rejects a body with no contents', () => {
    try {
      decodeGenerateBody({ systemInstruction: { parts: [] } }, 'm');
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) expect(err.category).toBe('invalid_request');
    }
  });
});

describe('gemini request — tool roundtrip (asymmetries 1, 2, 5)', () => {
  const wire = loadFixture('gemini', 'tool-roundtrip.request.json');
  const request = decodeGenerateBody(wire, 'gemini-3.6-flash');

  it('renames the model role to assistant (asymmetry 5)', () => {
    expect(wire.contents[1].role).toBe('model');
    expect(request.input[1]?.role).toBe('assistant');
  });

  it('synthesises an id for a call that has none (asymmetry 1)', () => {
    // Gemini sends no ids at all — but the IR requires one, because OpenAI cannot
    // express a tool result without it.
    expect(wire.contents[1].parts[0].functionCall.id).toBeUndefined();

    const call = request.input[1]?.content[0] as InputToolCall;
    expect(call.id).toBeTruthy();
  });

  it('generates ids deterministically, because dialects are pure', () => {
    // No counters, no randomness: the same body must always yield the same ids.
    const a = decodeGenerateBody(wire, 'm');
    const b = decodeGenerateBody(wire, 'm');
    expect(a).toEqual(b);
  });

  it('links the result back to the call it answers, by name', () => {
    const call = request.input[1]?.content[0] as InputToolCall;
    const result = request.input[2]?.content[0] as InputToolResult;

    expect(result.type).toBe('tool_result');
    expect(result.name).toBe('get_weather');
    // The synthesised id ties the two together, so encoding to OpenAI works.
    expect(result.tool_call_id).toBe(call.id);
    expect(result.tool_call_id).not.toBe('');
  });

  it('has arguments as an object with no original string (asymmetry 2)', () => {
    const call = request.input[1]?.content[0] as InputToolCall;
    expect(call.arguments).toEqual({ city: 'Paris', unit: 'celsius' });
    // Nothing to preserve verbatim: Gemini never sent a string.
    expect(call.raw_arguments).toBeUndefined();
  });

  it('flattens grouped functionDeclarations', () => {
    expect(wire.tools[0].functionDeclarations).toHaveLength(1);
    expect(request.tools).toHaveLength(1);
    expect(request.tools?.[0]?.name).toBe('get_weather');
  });

  it('maps ANY + one allowed name to a forced function', () => {
    const forced = decodeGenerateBody(
      {
        contents: [],
        toolConfig: {
          functionCallingConfig: {
            mode: 'ANY',
            allowedFunctionNames: ['get_weather'],
          },
        },
      },
      'm',
    );
    expect(forced.tool_choice).toEqual({
      type: 'function',
      name: 'get_weather',
    });

    const any = decodeGenerateBody(
      { contents: [], toolConfig: { functionCallingConfig: { mode: 'ANY' } } },
      'm',
    );
    expect(any.tool_choice).toBe('required');
  });
});

describe('gemini request — round trip', () => {
  it.each(['simple.request.json', 'tool-roundtrip.request.json'])(
    '%s survives decode → encode',
    (name) => {
      const wire = loadFixture('gemini', name);
      const { body, warnings } = encodeGenerateBody(
        decodeGenerateBody(wire, 'gemini-3.6-flash'),
      );

      expect(warnings).toEqual([]);
      expect(body).toEqual(wire);
    },
  );
});

describe('gemini request — encode', () => {
  it('refuses a tool result with no function name', () => {
    // Asymmetry 1 biting in the direction that can actually fail: Gemini
    // correlates by name and has nowhere to put an id.
    const { body, warnings } = encodeGenerateBody({
      model: 'm',
      input: [
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_call_id: 'call_1', content: { ok: true } },
          ],
        },
      ],
    });

    expect(warnings[0]).toMatchObject({ code: 'unsupported_content' });
    expect(body.contents).toEqual([]);
  });

  it('wraps a non-object tool result, which Gemini requires', () => {
    const { body } = encodeGenerateBody({
      model: 'm',
      input: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_call_id: 'c',
              name: 'f',
              content: 'plain string',
            },
          ],
        },
      ],
    });
    const parts = (body.contents as any[])[0].parts;
    expect(parts[0].functionResponse.response).toEqual({ result: 'plain string' });
  });

  it('serialises raw_arguments when there is no parsed form', () => {
    const { body } = encodeGenerateBody({
      model: 'm',
      input: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              id: 'c',
              name: 'f',
              arguments: null,
              raw_arguments: '{"a":1}',
            },
          ],
        },
      ],
    });
    const parts = (body.contents as any[])[0].parts;
    expect(parts[0].functionCall.args).toEqual({ a: 1 });
  });

  it('turns a mid-conversation system message into a user turn', () => {
    // Gemini has no system role in `contents`, so the alternative to this is
    // dropping the message.
    const { body } = encodeGenerateBody({
      model: 'm',
      input: [
        { role: 'system', content: [{ type: 'input_text', text: 'Rule.' }] },
      ],
    });
    expect((body.contents as any[])[0].role).toBe('user');
  });

  it('warns about params Gemini cannot express', () => {
    const { warnings } = encodeGenerateBody({
      model: 'm',
      input: [],
      parallel_tool_calls: true,
      user: 'user-123',
    });
    expect(warnings.map((w) => w.param).sort()).toEqual([
      'parallel_tool_calls',
      'user',
    ]);
  });
});

describe('gemini request — the JSON Schema dialect problem', () => {
  it('strips keys Gemini rejects, and says so', () => {
    // The asymmetry that only appeared while writing the encoder: Gemini accepts
    // a SUBSET of OpenAPI Schema and 400s on unknown keys — including
    // `additionalProperties`, which OpenAI's own structured-output docs recommend.
    const openaiWire = loadFixture('openai', 'tool-roundtrip.request.json');
    expect(openaiWire.tools[0].function.parameters.additionalProperties).toBe(
      false,
    );

    const fromOpenAI = decodeChatBody(openaiWire).request;
    const { body, warnings } = encodeGenerateBody(fromOpenAI);

    const declaration = (body.tools as any[])[0].functionDeclarations[0];
    expect(declaration.parameters.additionalProperties).toBeUndefined();
    expect(declaration.parameters.properties.city).toEqual({
      type: 'string',
      description: 'City name',
    });

    expect(warnings.some((w) => w.message.includes('additionalProperties'))).toBe(
      true,
    );
  });

  it('strips nested unsupported keys too', () => {
    const { body } = encodeGenerateBody({
      model: 'm',
      input: [],
      tools: [
        {
          type: 'function',
          name: 'f',
          parameters: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: {
              nested: { type: 'object', additionalProperties: false },
            },
          },
        },
      ],
    });
    const params = (body.tools as any[])[0].functionDeclarations[0].parameters;
    expect(params.$schema).toBeUndefined();
    expect(params.properties.nested.additionalProperties).toBeUndefined();
    expect(params.properties.nested.type).toBe('object');
  });

  it('reports that a schema name cannot survive (asymmetry 9)', () => {
    const { body, warnings } = encodeGenerateBody({
      model: 'm',
      input: [],
      text: {
        format: {
          type: 'json_schema',
          name: 'book',
          schema: { type: 'object' },
          strict: true,
        },
      },
    });

    expect((body.generationConfig as any).responseMimeType).toBe(
      'application/json',
    );
    const params = warnings.map((w) => w.param);
    expect(params).toContain('text.format.name');
    expect(params).toContain('text.format.strict');
  });
});

describe('gemini request — replaying a tool call needs its signature', () => {
  /**
   * The 400 this fixes, measured against `gemini-3.6-flash` on 2026-08-10:
   *
   * | turn 2 | result |
   * |---|---|
   * | `functionCall{name,args}` | 400 `missing a thought_signature` |
   * | + `thoughtSignature` | 200 |
   * | + `id`, no signature | 400 |
   *
   * Necessary and sufficient, and the `id` is irrelevant.
   */
  const withCall = (signature?: string) => ({
    model: 'm',
    input: [
      {
        role: 'assistant' as const,
        content: [
          {
            type: 'tool_call' as const,
            id: 'call_1',
            name: 'get_weather',
            arguments: { city: 'Paris' },
            ...(signature !== undefined && { signature }),
          },
        ],
      },
    ],
  });

  it('emits it beside functionCall, which is what unblocks the second turn', () => {
    const { body } = encodeGenerateBody(withCall('sig-abc'));
    const part = (body.contents as any[])[0].parts[0];

    expect(part.thoughtSignature).toBe('sig-abc');
    // A sibling, not a field inside the call.
    expect(part.functionCall.thoughtSignature).toBeUndefined();
    expect(part.functionCall).toEqual({
      name: 'get_weather',
      args: { city: 'Paris' },
    });
  });

  it('omits it entirely when the IR carries none', () => {
    const part = (encodeGenerateBody(withCall()).body.contents as any[])[0].parts[0];
    expect(part).not.toHaveProperty('thoughtSignature');
  });

  it('still sends no id, because Gemini ignores it (asymmetry 1)', () => {
    // Verified live: a foreign id, one of our synthesised ids and no id at all all
    // answer 200. Sending one would make the original survive a cross-dialect trip
    // that is documented as losing it.
    const part = (encodeGenerateBody(withCall('sig')).body.contents as any[])[0]
      .parts[0];
    expect(part.functionCall.id).toBeUndefined();
  });

  it('carries the signature through a decode → encode round trip', () => {
    // The proxy path: a client replays a call correctly and we must not strip it.
    const wire = loadFixture('gemini', 'tool-roundtrip.request.json');
    const { body } = encodeGenerateBody(decodeGenerateBody(wire, 'm'));

    expect((body.contents as any[])[1].parts[0].thoughtSignature).toBe(
      wire.contents[1].parts[0].thoughtSignature,
    );
  });
});
