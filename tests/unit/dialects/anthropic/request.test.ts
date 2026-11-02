import { describe, it, expect } from 'vitest';
import { anthropicDialect } from '../../../../src/dialects/index.js';
import { isHelixError } from '../../../../src/core/index.js';
import type {
  DecodedRequest,
  HelixRequest,
  InputReasoning,
  InputToolCall,
  InputToolResult,
  WireRequest,
} from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';

/**
 * `POST /v1/messages` ⇄ IR.
 *
 * The fixtures are hand-written to spec, since llm-mock ignores `tools` and
 * `max_tokens`; the shapes follow Anthropic's documented examples.
 */

const messagesRequest = (body: unknown): WireRequest => ({
  method: 'POST',
  path: '/v1/messages',
  body,
});

function decode(body: unknown): HelixRequest {
  const decoded = anthropicDialect.decodeRequest(messagesRequest(body));
  if (decoded.operation !== 'responses.create') {
    throw new Error('expected a generation request');
  }
  return decoded.request;
}

/** A request that arrived from elsewhere, so the encoder treats it as foreign. */
const fromOpenAI = (request: HelixRequest, stream = false): DecodedRequest => ({
  operation: 'responses.create',
  stream,
  request,
  source: { dialect: 'openai', surface: 'openai.chat' },
});

function encode(request: HelixRequest, stream = false) {
  const { wire, warnings } = anthropicDialect.encodeRequest(fromOpenAI(request, stream));
  return { body: wire.body as Record<string, any>, warnings, wire };
}

describe('anthropic request — decode', () => {
  it('reads the simple fixture into the same IR the other dialects produce', () => {
    const request = decode(loadFixture('anthropic', 'simple.request.json'));

    expect(request.model).toBe('claude-haiku-5-5');
    expect(request.instructions).toBe('Be concise.');
    expect(request.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'Say hello in 3 words.' }] },
    ]);
    expect(request.max_output_tokens).toBe(100);
    expect(request.temperature).toBe(0.5);
    expect(request.passthrough).toBeUndefined();
  });

  it('requires model and messages', () => {
    for (const body of [{ messages: [] }, { model: 'm' }, 'nope']) {
      try {
        decode(body);
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (isHelixError(err)) expect(err.category).toBe('invalid_request');
      }
    }
  });

  it('joins a system array into one instructions string', () => {
    const request = decode({
      model: 'm',
      max_tokens: 1,
      system: [
        { type: 'text', text: 'One.', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 'Two.' },
      ],
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(request.instructions).toBe('One.\n\nTwo.');
  });

  it('keeps a tool call and its result as parts of user and assistant turns', () => {
    const request = decode(loadFixture('anthropic', 'tool-roundtrip.request.json'));

    const call = request.input[1]?.content[0] as InputToolCall;
    expect(request.input[1]?.role).toBe('assistant');
    expect(call.type).toBe('tool_call');
    expect(call.id).toBe('toolu_01A09q90qw90lq917835lq9');
    // An object on this wire, so nothing to preserve as a raw string.
    expect(call.arguments).toEqual({ city: 'Paris', unit: 'celsius' });
    expect(call.raw_arguments).toBeUndefined();

    const result = request.input[2]?.content[0] as InputToolResult;
    expect(request.input[2]?.role).toBe('user');
    expect(result.tool_call_id).toBe(call.id);
    // Recovered from the call, for Gemini's sake (asymmetry 1).
    expect(result.name).toBe('get_weather');
    // JSON text becomes the parsed value, the form Gemini sends natively.
    expect(result.content).toEqual({ temp: 18, conditions: 'cloudy' });

    expect(request.tools).toEqual([
      {
        type: 'function',
        name: 'get_weather',
        description: 'Get the current weather for a city.',
        parameters: expect.objectContaining({ type: 'object' }),
      },
    ]);
    expect(request.tool_choice).toBe('auto');
  });

  it('reads is_error on a tool result', () => {
    const request = decode({
      model: 'm',
      max_tokens: 1,
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'f', input: {} }],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'boom', is_error: true },
          ],
        },
      ],
    });
    const result = request.input[2]?.content[0] as InputToolResult;
    expect(result.is_error).toBe(true);
    expect(result.content).toBe('boom');
  });

  it('maps tool_choice, with disable_parallel_tool_use as its own flag', () => {
    const base = { model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'x' }] };

    expect(decode({ ...base, tool_choice: { type: 'any' } }).tool_choice).toBe('required');
    expect(decode({ ...base, tool_choice: { type: 'none' } }).tool_choice).toBe('none');
    expect(decode({ ...base, tool_choice: { type: 'tool', name: 'f' } }).tool_choice).toEqual({
      type: 'function',
      name: 'f',
    });

    const serial = decode({
      ...base,
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    });
    expect(serial.tool_choice).toBe('auto');
    expect(serial.parallel_tool_calls).toBe(false);
  });

  it('reads thinking blocks with their signature, and redacted ones without text', () => {
    const request = decode({
      model: 'm',
      max_tokens: 1,
      messages: [
        { role: 'user', content: 'x' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm', signature: 'sig_1' },
            { type: 'redacted_thinking', data: 'enc_2' },
            { type: 'text', text: 'ok' },
          ],
        },
      ],
    });

    const [thinking, redacted] = request.input[1]?.content as InputReasoning[];
    expect(thinking).toEqual({ type: 'reasoning', text: 'hmm', signature: 'sig_1' });
    // No `text` key at all — that absence is what encodes it back as redacted.
    expect(redacted).toEqual({ type: 'reasoning', signature: 'enc_2' });
    expect(redacted).not.toHaveProperty('text');
  });

  it('reads a thinking budget and an effort level into reasoning', () => {
    const request = decode({
      model: 'm',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'x' }],
      thinking: { type: 'enabled', budget_tokens: 2048, display: 'summarized' },
      output_config: { effort: 'xhigh', task_budget: { type: 'tokens', total: 50000 } },
    });

    expect(request.reasoning).toEqual({ max_tokens: 2048, summary: 'auto', effort: 'xhigh' });
    // `thinking` was read, so it is not also passthrough; the unmapped half of
    // `output_config` is.
    expect(request.passthrough).toEqual({
      output_config: { task_budget: { type: 'tokens', total: 50000 } },
    });
  });

  it('keeps an adaptive thinking setting verbatim, since the IR cannot say it', () => {
    const request = decode({
      model: 'm',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'x' }],
      thinking: { type: 'adaptive' },
    });
    expect(request.reasoning).toBeUndefined();
    expect(request.passthrough).toEqual({ thinking: { type: 'adaptive' } });
  });

  it('maps a JSON schema output format, naming it after the schema title', () => {
    const request = decode({
      model: 'm',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'x' }],
      output_config: {
        format: { type: 'json_schema', schema: { title: 'Weather', type: 'object' } },
      },
    });
    expect(request.text?.format).toEqual({
      type: 'json_schema',
      name: 'Weather',
      schema: { title: 'Weather', type: 'object' },
    });
  });

  it('maps images and documents onto input_file', () => {
    const request = decode({
      model: 'm',
      max_tokens: 1,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            { type: 'document', source: { type: 'file', file_id: 'file_1' }, title: 'Report' },
            { type: 'image', source: { type: 'url', url: 'https://x/y.png' } },
            { type: 'text', text: 'describe' },
          ],
        },
      ],
    });

    expect(request.input[0]?.content).toEqual([
      { type: 'input_file', file_data: 'AAAA', mime_type: 'image/png' },
      { type: 'input_file', file_id: 'file_1', filename: 'Report' },
      { type: 'input_file', file_data: 'https://x/y.png' },
      { type: 'input_text', text: 'describe' },
    ]);
  });

  it('puts everything it does not map into passthrough', () => {
    const request = decode({
      model: 'm',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'x' }],
      metadata: { user_id: 'u-1' },
      stop_sequences: ['END'],
      top_k: 40,
      cache_control: { type: 'ephemeral' },
      service_tier: 'auto',
      container: 'cont_1',
    });

    expect(request.user).toBe('u-1');
    expect(request.stop).toEqual(['END']);
    expect(request.top_k).toBe(40);
    expect(request.passthrough).toEqual({
      cache_control: { type: 'ephemeral' },
      service_tier: 'auto',
      container: 'cont_1',
    });
  });

  it('drops server tools, loudly documented as a gap', () => {
    const request = decode({
      model: 'm',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'x' }],
      tools: [
        { type: 'web_search_20260209', name: 'web_search' },
        { name: 'f', input_schema: { type: 'object' } },
      ],
    });
    expect(request.tools?.map((t) => t.name)).toEqual(['f']);
  });

  it('reports the stream flag separately', () => {
    const decoded = anthropicDialect.decodeRequest(
      messagesRequest({ model: 'm', max_tokens: 1, messages: [], stream: true }),
    );
    expect(decoded.operation === 'responses.create' && decoded.stream).toBe(true);
  });
});

describe('anthropic request — encode', () => {
  const SIMPLE: HelixRequest = {
    model: 'claude-haiku-5-5',
    instructions: 'Be concise.',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Say hello in 3 words.' }] }],
    max_output_tokens: 100,
    temperature: 0.5,
  };

  it('reproduces the simple fixture from the IR', () => {
    const { body, wire, warnings } = encode(SIMPLE);

    expect(wire.method).toBe('POST');
    expect(wire.path).toBe('/v1/messages');
    expect(wire.headers).toEqual({
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    });
    expect(warnings).toEqual([]);
    expect(body).toEqual({
      model: 'claude-haiku-5-5',
      max_tokens: 100,
      system: 'Be concise.',
      // A lone text block goes out as the bare string, as it came in.
      messages: [{ role: 'user', content: 'Say hello in 3 words.' }],
      temperature: 0.5,
    });
  });

  it('supplies max_tokens when the IR has none, and says so', () => {
    const { body, warnings } = encode({ model: 'm', input: [] });
    expect(body.max_tokens).toBe(8192);
    expect(warnings).toEqual([
      expect.objectContaining({ code: 'lossy_conversion', param: 'max_output_tokens' }),
    ]);
  });

  it('round-trips its own fixtures byte for byte', () => {
    for (const name of ['simple', 'tool-roundtrip'] as const) {
      const fixture = loadFixture('anthropic', `${name}.request.json`);
      const decoded = anthropicDialect.decodeRequest(messagesRequest(fixture));
      const { wire, warnings } = anthropicDialect.encodeRequest(decoded);

      expect(warnings).toEqual([]);
      expect(wire.body).toEqual(fixture);
    }
  });

  it('writes a tool result as text and keeps is_error', () => {
    const { body } = encode({
      model: 'm',
      max_output_tokens: 1,
      input: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_call_id: 't1',
              content: { temp: 18 },
              is_error: true,
            },
          ],
        },
      ],
    });
    expect(body.messages[0].content[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 't1',
      content: '{"temp":18}',
      is_error: true,
    });
  });

  it('parses OpenAI-style string arguments into the input object', () => {
    // What a tool call decoded from chat/completions looks like.
    const { body } = encode({
      model: 'm',
      max_output_tokens: 1,
      input: [
        {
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
    });
    expect(body.messages[0].content[0]).toEqual({
      type: 'tool_use',
      id: 'call_1',
      name: 'f',
      input: { a: 1 },
    });
  });

  it('folds a foreign mid-conversation system message into the prompt, with a warning', () => {
    const { body, warnings } = encode({
      model: 'm',
      max_output_tokens: 1,
      instructions: 'First.',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'a' }] },
        { role: 'system', content: [{ type: 'input_text', text: 'Terse now.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'b' }] },
      ],
    });

    expect(body.system).toBe('First.\n\nTerse now.');
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'user']);
    expect(warnings).toEqual([
      expect.objectContaining({ code: 'lossy_conversion', param: 'input[1]' }),
    ]);
  });

  it('keeps a mid-conversation system message in place on a same-dialect round trip', () => {
    const decoded = anthropicDialect.decodeRequest(
      messagesRequest({
        model: 'm',
        max_tokens: 1,
        messages: [
          { role: 'user', content: 'a' },
          { role: 'system', content: 'Terse now.' },
        ],
      }),
    );
    const { wire, warnings } = anthropicDialect.encodeRequest(decoded);
    const body = wire.body as Record<string, any>;

    expect(warnings).toEqual([]);
    expect(body.system).toBeUndefined();
    expect(body.messages[1]).toEqual({ role: 'system', content: 'Terse now.' });
  });

  it('writes tool_choice and folds parallel_tool_calls back into it', () => {
    const base: HelixRequest = { model: 'm', max_output_tokens: 1, input: [] };

    expect(encode({ ...base, tool_choice: 'required' }).body.tool_choice).toEqual({ type: 'any' });
    expect(encode({ ...base, tool_choice: { type: 'function', name: 'f' } }).body.tool_choice)
      .toEqual({ type: 'tool', name: 'f' });
    expect(encode({ ...base, parallel_tool_calls: false }).body.tool_choice).toEqual({
      type: 'auto',
      disable_parallel_tool_use: true,
    });
    expect(encode({ ...base, parallel_tool_calls: true }).body.tool_choice).toBeUndefined();
  });

  it('defaults a tool with no parameters to an empty object schema', () => {
    const { body } = encode({
      model: 'm',
      max_output_tokens: 1,
      input: [],
      tools: [{ type: 'function', name: 'noop', strict: true }],
    });
    expect(body.tools).toEqual([
      { name: 'noop', input_schema: { type: 'object', properties: {} }, strict: true },
    ]);
  });

  it('writes reasoning as a thinking budget plus output_config.effort', () => {
    const { body, warnings } = encode({
      model: 'm',
      max_output_tokens: 1,
      input: [],
      reasoning: { max_tokens: 1024, effort: 'max', summary: 'none' },
    });
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 1024, display: 'omitted' });
    expect(body.output_config).toEqual({ effort: 'max' });
    expect(warnings).toEqual([]);
  });

  it("raises 'minimal' to 'low', the lowest effort this wire has", () => {
    const { body, warnings } = encode({
      model: 'm',
      max_output_tokens: 1,
      input: [],
      reasoning: { effort: 'minimal' },
    });
    expect(body.output_config).toEqual({ effort: 'low' });
    expect(warnings).toEqual([
      expect.objectContaining({ code: 'lossy_conversion', param: 'reasoning.effort' }),
    ]);
  });

  it('writes a JSON schema format and refuses schema-less JSON mode', () => {
    const schema = { type: 'object', properties: { a: { type: 'string' } } };
    expect(
      encode({
        model: 'm',
        max_output_tokens: 1,
        input: [],
        text: { format: { type: 'json_schema', name: 'x', schema } },
      }).body.output_config,
    ).toEqual({ format: { type: 'json_schema', schema } });

    const { body, warnings } = encode({
      model: 'm',
      max_output_tokens: 1,
      input: [],
      text: { format: { type: 'json_object' } },
    });
    expect(body.output_config).toBeUndefined();
    expect(warnings).toEqual([
      expect.objectContaining({ code: 'unsupported_param', param: 'text.format' }),
    ]);
  });

  it('warns for every parameter this wire cannot express', () => {
    const { warnings } = encode({
      model: 'm',
      max_output_tokens: 1,
      input: [],
      n: 2,
      seed: 7,
      presence_penalty: 0.1,
      frequency_penalty: 0.2,
      store: true,
      previous_response_id: 'r1',
    });
    expect(warnings.map((w) => w.param).sort()).toEqual([
      'frequency_penalty',
      'n',
      'presence_penalty',
      'previous_response_id',
      'seed',
      'store',
    ]);
    expect(warnings.every((w) => w.code === 'unsupported_param')).toBe(true);
  });

  it('throws instead of warning when asked to', () => {
    expect(() =>
      anthropicDialect.encodeRequest(fromOpenAI({ model: 'm', max_output_tokens: 1, input: [], n: 2 }), {
        onUnsupported: 'throw',
      }),
    ).toThrow(/n was dropped/);
  });

  it('drops a reasoning part without a signature rather than sending a 400', () => {
    const { body, warnings } = encode({
      model: 'm',
      max_output_tokens: 1,
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'a' }] },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'from openai, no signature' },
            { type: 'input_text', text: 'answer' },
          ],
        },
      ],
    });
    // What is left is a lone text block, which goes out as the bare string.
    expect(body.messages[1].content).toBe('answer');
    expect(warnings).toEqual([
      expect.objectContaining({ code: 'unsupported_content', param: 'input[1].content[0]' }),
    ]);
  });

  it('writes files by what is known about them', () => {
    const { body, warnings } = encode({
      model: 'm',
      max_output_tokens: 1,
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_file', file_id: 'file_1', mime_type: 'image/png' },
            { type: 'input_file', file_id: 'file_2' },
            { type: 'input_file', file_data: 'https://x/y.pdf' },
            { type: 'input_file', file_data: 'data:image/jpeg;base64,/9j/4AAQ' },
            { type: 'input_file', file_data: new Uint8Array([104, 105]), mime_type: 'image/gif' },
            { type: 'input_file', file_data: 'hello', mime_type: 'text/plain', filename: 'h.txt' },
            // No MIME type and nothing to infer one from: dropped, with a warning.
            { type: 'input_file', file_data: 'AAAA' },
          ],
        },
      ],
    });

    expect(body.messages[0].content).toEqual([
      { type: 'image', source: { type: 'file', file_id: 'file_1' } },
      { type: 'document', source: { type: 'file', file_id: 'file_2' } },
      { type: 'document', source: { type: 'url', url: 'https://x/y.pdf' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/4AAQ' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: 'aGk=' } },
      {
        type: 'document',
        source: { type: 'text', media_type: 'text/plain', data: 'hello' },
        title: 'h.txt',
      },
    ]);
    expect(warnings).toEqual([
      expect.objectContaining({ code: 'unsupported_content', param: 'input[0].content[6]' }),
    ]);
  });

  it('skips a turn with nothing encodable rather than sending empty content', () => {
    const { body } = encode({
      model: 'm',
      max_output_tokens: 1,
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'a' }] },
        { role: 'assistant', content: [{ type: 'reasoning', text: 'no signature' }] },
      ],
    });
    expect(body.messages).toHaveLength(1);
  });

  it('forwards passthrough without overwriting mapped fields', () => {
    const { body } = encode({
      model: 'm',
      max_output_tokens: 1,
      input: [],
      reasoning: { effort: 'high' },
      passthrough: {
        model: 'ignored',
        service_tier: 'auto',
        output_config: { effort: 'low', task_budget: { type: 'tokens', total: 20000 } },
      },
    });
    expect(body.model).toBe('m');
    expect(body.service_tier).toBe('auto');
    // The mapped half wins; the unmapped half rejoins it.
    expect(body.output_config).toEqual({
      effort: 'high',
      task_budget: { type: 'tokens', total: 20000 },
    });
  });

  it('sets stream in the body', () => {
    expect(encode(SIMPLE, true).body.stream).toBe(true);
    expect(encode(SIMPLE, false).body.stream).toBeUndefined();
  });
});
