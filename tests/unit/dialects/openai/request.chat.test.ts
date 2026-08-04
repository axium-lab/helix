import { describe, it, expect } from 'vitest';
import {
  decodeChatBody,
  encodeChatBody,
} from '../../../../src/dialects/openai/request.chat.js';
import { isHelixError } from '../../../../src/core/index.js';
import type {
  InputToolCall,
  InputToolResult,
} from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';

describe('openai chat request — decode', () => {
  it('lifts a leading system message into instructions (asymmetry 6)', () => {
    const wire = loadFixture('openai', 'simple.request.json');
    const { request, stream } = decodeChatBody(wire);

    expect(request.instructions).toBe('Be concise.');
    // No longer a message, so encoding to Gemini cannot duplicate it.
    expect(request.input).toHaveLength(1);
    expect(request.input[0]?.role).toBe('user');
    expect(stream).toBe(false);
  });

  it('normalises the two max-token spellings', () => {
    expect(
      decodeChatBody({ model: 'm', messages: [], max_tokens: 50 }).request
        .max_output_tokens,
    ).toBe(50);
    expect(
      decodeChatBody({ model: 'm', messages: [], max_completion_tokens: 70 })
        .request.max_output_tokens,
    ).toBe(70);
    // The newer name wins when both are present.
    expect(
      decodeChatBody({
        model: 'm',
        messages: [],
        max_tokens: 50,
        max_completion_tokens: 70,
      }).request.max_output_tokens,
    ).toBe(70);
  });

  it('always makes stop an array', () => {
    expect(decodeChatBody({ model: 'm', messages: [], stop: 'END' }).request.stop)
      .toEqual(['END']);
    expect(
      decodeChatBody({ model: 'm', messages: [], stop: ['A', 'B'] }).request.stop,
    ).toEqual(['A', 'B']);
  });

  it('detects the stream flag without putting it in the IR', () => {
    const { request, stream } = decodeChatBody({
      model: 'm',
      messages: [],
      stream: true,
    });
    expect(stream).toBe(true);
    expect('stream' in request).toBe(false);
  });

  it('keeps unrecognised fields in passthrough', () => {
    // The silent-loss guard: logprobs has no IR field and no Gemini equivalent,
    // but it must not simply vanish.
    const { request } = decodeChatBody({
      model: 'm',
      messages: [],
      logprobs: true,
      service_tier: 'flex',
    });
    expect(request.passthrough).toEqual({ logprobs: true, service_tier: 'flex' });
  });

  it('rejects a malformed body with HelixError', () => {
    for (const bad of [null, 'string', { messages: [] }, { model: 'm' }]) {
      try {
        decodeChatBody(bad);
        expect.unreachable(`should have thrown for ${JSON.stringify(bad)}`);
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (isHelixError(err)) expect(err.category).toBe('invalid_request');
      }
    }
  });
});

describe('openai chat request — tool roundtrip (asymmetries 1 and 2)', () => {
  const wire = loadFixture('openai', 'tool-roundtrip.request.json');
  const { request } = decodeChatBody(wire);

  it('recovers the function name for a tool result', () => {
    // The wire `tool` message carries only an id. The name has to be found in the
    // tool call that requested it — and that name is the only thing Gemini can
    // correlate on, so without this a translation to Gemini has nothing to match.
    expect(wire.messages[2].name).toBeUndefined();

    const result = request.input[2]?.content[0] as InputToolResult;
    expect(result.type).toBe('tool_result');
    expect(result.tool_call_id).toBe('call_9RkT2mQ1');
    expect(result.name).toBe('get_weather');
  });

  it('drops the tool role, wrapping the result in a user message', () => {
    expect(wire.messages[2].role).toBe('tool');
    expect(request.input[2]?.role).toBe('user');
  });

  it('keeps arguments parsed and verbatim', () => {
    const call = request.input[1]?.content[0] as InputToolCall;
    expect(call.arguments).toEqual({ city: 'Paris', unit: 'celsius' });
    expect(call.raw_arguments).toBe('{"city":"Paris","unit":"celsius"}');
  });

  it('hoists tools out of the function wrapper', () => {
    expect(request.tools).toHaveLength(1);
    expect(request.tools?.[0]).toMatchObject({
      type: 'function',
      name: 'get_weather',
      description: 'Get the current weather for a city.',
    });
    expect(request.tool_choice).toBe('auto');
    expect(request.parallel_tool_calls).toBe(true);
  });
});

describe('openai chat request — round trip', () => {
  /**
   * The invariant of this phase: decode then encode reproduces what came in.
   * Anything the IR cannot hold shows up here as a difference.
   */
  it.each(['simple.request.json', 'tool-roundtrip.request.json'])(
    '%s survives decode → encode',
    (name) => {
      const wire = loadFixture('openai', name);
      const { request, stream } = decodeChatBody(wire);
      const { body, warnings } = encodeChatBody(request, stream);

      expect(warnings).toEqual([]);
      expect(body).toEqual(wire);
    },
  );

  it('reproduces the tool message with its id, byte-exact', () => {
    const wire = loadFixture('openai', 'tool-roundtrip.request.json');
    const { request, stream } = decodeChatBody(wire);
    const { body } = encodeChatBody(request, stream);

    const messages = body.messages as Record<string, unknown>[];
    expect(messages[2]).toEqual({
      role: 'tool',
      tool_call_id: 'call_9RkT2mQ1',
      content: '{"temp":18,"conditions":"cloudy"}',
    });

    // The assistant turn keeps `content: null` and the original argument string.
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: null,
    });
    const calls = (messages[1] as Record<string, unknown>)
      .tool_calls as Record<string, any>[];
    expect(calls[0]?.function.arguments).toBe(
      '{"city":"Paris","unit":"celsius"}',
    );
  });
});

describe('openai chat request — encode warnings', () => {
  it('reports parameters this surface cannot express', () => {
    const { warnings } = encodeChatBody(
      { model: 'm', input: [], top_k: 40 },
      false,
    );
    expect(warnings).toEqual([
      {
        code: 'unsupported_param',
        message: expect.stringContaining('top_k'),
        param: 'top_k',
      },
    ]);
  });

  it('honours onUnsupported: ignore and throw', () => {
    const req = { model: 'm', input: [], top_k: 40 };

    expect(
      encodeChatBody(req, false, { onUnsupported: 'ignore' }).warnings,
    ).toEqual([]);

    try {
      encodeChatBody(req, false, { onUnsupported: 'throw' });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
    }
  });

  it('never lets passthrough overwrite a mapped field', () => {
    const { body } = encodeChatBody(
      {
        model: 'real-model',
        input: [],
        passthrough: { model: 'hijacked', logprobs: true },
      },
      false,
    );
    expect(body.model).toBe('real-model');
    expect(body.logprobs).toBe(true);
  });
});
