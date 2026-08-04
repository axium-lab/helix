import { describe, it, expect } from 'vitest';
import {
  decodeResponsesBody,
  encodeResponsesBody,
} from '../../../../src/dialects/openai/request.responses.js';
import { decodeChatBody } from '../../../../src/dialects/openai/request.chat.js';
import { isHelixError } from '../../../../src/core/index.js';
import type {
  InputToolCall,
  InputToolResult,
} from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';

describe('openai responses request — decode', () => {
  it('takes instructions straight across, with no lifting', () => {
    // Unlike chat/completions, this surface already has a dedicated field — the
    // same one the IR uses, since v0.1 borrowed its vocabulary from here.
    const wire = loadFixture('openai', 'responses-simple.request.json');
    const { request } = decodeResponsesBody(wire);

    expect(request.instructions).toBe('Be concise.');
    expect(request.max_output_tokens).toBe(100);
    expect(request.temperature).toBe(0.5);
    expect(request.input).toHaveLength(1);
  });

  it('accepts a bare string as shorthand for one user message', () => {
    const { request } = decodeResponsesBody({ model: 'm', input: 'Hello' });
    expect(request.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
    ]);
  });

  it('reads tools without a function wrapper to unpick', () => {
    const wire = loadFixture('openai', 'responses-tool-roundtrip.request.json');
    const { request } = decodeResponsesBody(wire);

    expect(request.tools?.[0]).toMatchObject({
      type: 'function',
      name: 'get_weather',
    });
    expect(request.tool_choice).toBe('auto');
  });

  it('maps reasoning effort, which chat/completions cannot express', () => {
    const { request } = decodeResponsesBody({
      model: 'm',
      input: 'x',
      reasoning: { effort: 'high' },
    });
    expect(request.reasoning).toEqual({ effort: 'high' });
  });

  it('keeps surface-specific fields in passthrough', () => {
    const { request } = decodeResponsesBody({
      model: 'm',
      input: 'x',
      store: true,
      previous_response_id: 'resp_prev',
      truncation: 'auto',
    });
    expect(request.passthrough).toEqual({
      store: true,
      previous_response_id: 'resp_prev',
      truncation: 'auto',
    });
  });

  it('rejects a body with no input', () => {
    try {
      decodeResponsesBody({ model: 'm' });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) expect(err.category).toBe('invalid_request');
    }
  });
});

describe('openai responses request — flat items become messages', () => {
  const wire = loadFixture('openai', 'responses-tool-roundtrip.request.json');
  const { request } = decodeResponsesBody(wire);

  it('folds a function_call into the assistant turn', () => {
    // On the wire it is a sibling of the message, not a property of it.
    expect(wire.input[1].type).toBe('function_call');
    expect(wire.input[1].role).toBeUndefined();

    expect(request.input[1]?.role).toBe('assistant');
    const call = request.input[1]?.content[0] as InputToolCall;
    expect(call.type).toBe('tool_call');
    expect(call.id).toBe('call_9RkT2mQ1');
    expect(call.raw_arguments).toBe('{"city":"Paris","unit":"celsius"}');
  });

  it('recovers the function name for the output (asymmetry 1)', () => {
    // Same gap as chat/completions: the wire item carries call_id but no name.
    expect(wire.input[2].name).toBeUndefined();

    const result = request.input[2]?.content[0] as InputToolResult;
    expect(result.tool_call_id).toBe('call_9RkT2mQ1');
    expect(result.name).toBe('get_weather');
  });

  it('produces the same IR as the equivalent chat/completions request', () => {
    // The real proof that the IR is a pivot and not a copy of one API: two
    // different wire shapes, one identical intermediate form.
    const chatWire = loadFixture('openai', 'tool-roundtrip.request.json');
    const fromChat = decodeChatBody(chatWire).request;

    expect(request.input).toEqual(fromChat.input);
    expect(request.tools).toEqual(fromChat.tools);
    expect(request.tool_choice).toEqual(fromChat.tool_choice);
  });
});

describe('openai responses request — round trip', () => {
  it.each([
    'responses-simple.request.json',
    'responses-tool-roundtrip.request.json',
  ])('%s survives decode → encode', (name) => {
    const wire = loadFixture('openai', name);
    const { request, stream } = decodeResponsesBody(wire);
    const { body, warnings } = encodeResponsesBody(request, stream);

    expect(warnings).toEqual([]);
    expect(body).toEqual(wire);
  });

  it('splits tool calls back out into sibling items', () => {
    const wire = loadFixture('openai', 'responses-tool-roundtrip.request.json');
    const { request, stream } = decodeResponsesBody(wire);
    const { body } = encodeResponsesBody(request, stream);

    const items = body.input as Record<string, unknown>[];
    expect(items).toHaveLength(3);
    expect(items[1]).toEqual({
      type: 'function_call',
      call_id: 'call_9RkT2mQ1',
      name: 'get_weather',
      arguments: '{"city":"Paris","unit":"celsius"}',
    });
    expect(items[2]).toEqual({
      type: 'function_call_output',
      call_id: 'call_9RkT2mQ1',
      output: '{"temp":18,"conditions":"cloudy"}',
    });
  });

  it('marks assistant text as output_text, not input_text', () => {
    const { body } = encodeResponsesBody(
      {
        model: 'm',
        input: [
          { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
          { role: 'assistant', content: [{ type: 'input_text', text: 'hello' }] },
        ],
      },
      false,
    );
    const items = body.input as Record<string, any>[];
    expect(items[0]?.content[0].type).toBe('input_text');
    expect(items[1]?.content[0].type).toBe('output_text');
  });
});

describe('openai responses request — encode warnings', () => {
  it('reports the sampling params this surface lacks', () => {
    const { warnings } = encodeResponsesBody(
      {
        model: 'm',
        input: [],
        stop: ['END'],
        seed: 42,
        presence_penalty: 0.5,
        frequency_penalty: 0.5,
        top_k: 40,
      },
      false,
    );
    const params = warnings.map((w) => w.param).sort();
    expect(params).toEqual([
      'frequency_penalty',
      'presence_penalty',
      'seed',
      'stop',
      'top_k',
    ]);
  });

  it('warns that a reasoning token budget is not an effort level', () => {
    const { warnings } = encodeResponsesBody(
      { model: 'm', input: [], reasoning: { effort: 'high', max_tokens: 2048 } },
      false,
    );
    expect(warnings).toEqual([
      {
        code: 'lossy_conversion',
        message: expect.stringContaining('effort level'),
        param: 'reasoning.max_tokens',
      },
    ]);
  });

  it('does not warn about n when it is 1', () => {
    expect(
      encodeResponsesBody({ model: 'm', input: [], n: 1 }, false).warnings,
    ).toEqual([]);
    expect(
      encodeResponsesBody({ model: 'm', input: [], n: 3 }, false).warnings,
    ).toHaveLength(1);
  });
});
