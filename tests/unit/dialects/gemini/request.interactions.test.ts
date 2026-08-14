import { describe, it, expect } from 'vitest';
import {
  decodeInteractionsBody,
  encodeInteractionsBody,
} from '../../../../src/dialects/gemini/request.interactions.js';
import { isHelixError } from '../../../../src/core/index.js';
import type {
  HelixRequest,
  HelixResponseFormat,
  InputToolCall,
} from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';

const SIMPLE = 'interactions-simple.request.json';
const TOOLS = 'interactions-tool-roundtrip.request.json';

describe('interactions request — decode', () => {
  it('takes the model from the body, unlike generateContent', () => {
    const wire = loadFixture('gemini', SIMPLE);
    // The whole point of the difference: no URI segment needed.
    expect(wire.model).toBe('gemini-3.6-flash');
    expect(decodeInteractionsBody(wire).request.model).toBe('gemini-3.6-flash');
  });

  it('strips the models/ prefix so the id compares with OpenAI ids', () => {
    const { request } = decodeInteractionsBody({
      model: 'models/gemini-3.6-flash',
      input: 'hi',
    });
    expect(request.model).toBe('gemini-3.6-flash');
  });

  it('reads system_instruction as a plain string', () => {
    // Simpler than generateContent, where it is a Content with parts.
    const { request } = decodeInteractionsBody(loadFixture('gemini', SIMPLE));
    expect(request.instructions).toBe('Be concise.');
  });

  it('reads streaming off the body, not off a verb or a query flag', () => {
    expect(
      decodeInteractionsBody({ model: 'm', input: 'hi', stream: true }).stream,
    ).toBe(true);
    expect(decodeInteractionsBody({ model: 'm', input: 'hi' }).stream).toBe(false);
  });

  it('rejects a body with no input', () => {
    try {
      decodeInteractionsBody({ model: 'gemini-3.6-flash' });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err) && err.category).toBe('invalid_request');
    }
  });

  it('rejects an agent interaction rather than silently running a model', () => {
    // The IR has no concept of an agent run, so downgrading it would answer a
    // different question than the one asked.
    try {
      decodeInteractionsBody({ agent: 'deep-research-preview-04-2026', input: 'x' });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err) && err.message).toContain('Agent interactions');
    }
  });
});

describe('interactions request — the four input shapes', () => {
  it('accepts a bare string as one user turn', () => {
    const { request } = decodeInteractionsBody({ model: 'm', input: 'Hello' });
    expect(request.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
    ]);
  });

  it('collapses a Content[] into a single multimodal user turn', () => {
    // This is the shorthand the docs use for "one question, with an attachment".
    const { request } = decodeInteractionsBody({
      model: 'm',
      input: [
        { type: 'text', text: 'What is in this picture?' },
        { type: 'image', data: 'BASE64', mime_type: 'image/png' },
      ],
    });

    expect(request.input).toHaveLength(1);
    expect(request.input[0]?.role).toBe('user');
    expect(request.input[0]?.content).toEqual([
      { type: 'input_text', text: 'What is in this picture?' },
      { type: 'input_file', file_data: 'BASE64', mime_type: 'image/png' },
    ]);
  });

  it('reads a Step[] as a full conversation', () => {
    const { request } = decodeInteractionsBody({
      model: 'm',
      input: [
        { type: 'user_input', content: [{ type: 'text', text: 'Hello!' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'Hi there!' }] },
        { type: 'user_input', content: [{ type: 'text', text: 'Capital of France?' }] },
      ],
    });

    expect(request.input.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
  });

  it('reads a Turn[], the role-tagged shorthand', () => {
    const { request } = decodeInteractionsBody({
      model: 'm',
      input: [
        { role: 'user', content: 'Hello' },
        { role: 'model', content: [{ type: 'text', text: 'Hi' }] },
      ],
    });
    expect(request.input.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('tells Content[] and Step[] apart by the discriminator, not by guessing', () => {
    // Both are arrays of objects with a `type`; only the value distinguishes them.
    const asContent = decodeInteractionsBody({
      model: 'm',
      input: [{ type: 'text', text: 'x' }],
    });
    const asStep = decodeInteractionsBody({
      model: 'm',
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'x' }] }],
    });
    expect(asContent.request.input).toEqual(asStep.request.input);
  });
});

describe('interactions request — steps regroup into messages', () => {
  it('merges a model_output and its function_call into one assistant message', () => {
    // Flat on the wire, nested in the IR. Without the merge this would decode as
    // two assistant messages and re-encode as two model_outputs.
    const { request } = decodeInteractionsBody({
      model: 'm',
      input: [
        { type: 'user_input', content: [{ type: 'text', text: 'weather?' }] },
        {
          type: 'function_call',
          id: 'call_1',
          name: 'get_weather',
          arguments: { city: 'Paris' },
        },
        {
          type: 'function_call',
          id: 'call_2',
          name: 'get_time',
          arguments: { city: 'Paris' },
        },
      ],
    });

    expect(request.input).toHaveLength(2);
    expect(request.input[1]?.role).toBe('assistant');
    expect(request.input[1]?.content).toHaveLength(2);
  });

  it('carries the real tool call id, so asymmetry 1 does not apply here', () => {
    const { request } = decodeInteractionsBody(loadFixture('gemini', TOOLS));
    const call = request.input
      .flatMap((m) => m.content)
      .find((p): p is InputToolCall => p.type === 'tool_call');

    // Nothing synthesised: `call_gemini_1_0` is what generateContent would need.
    expect(call?.id).toBe('call_98231');
    expect(call?.arguments).toEqual({ city: 'Paris', unit: 'celsius' });
  });

  it('correlates a result by id rather than by function name', () => {
    const { request } = decodeInteractionsBody(loadFixture('gemini', TOOLS));
    const result = request.input
      .flatMap((m) => m.content)
      .find((p) => p.type === 'tool_result');

    expect(result).toMatchObject({
      tool_call_id: 'call_98231',
      name: 'get_weather',
      content: { temp: 18, conditions: 'cloudy' },
    });
  });

  it('keeps a thought step, because without its signature the next turn is a 400', () => {
    // Verified against the live API on 2026-08-10: replaying function_call +
    // function_result without the preceding thought answers `400 Request contains
    // an invalid argument`; with it, 200.
    const { request } = decodeInteractionsBody(loadFixture('gemini', TOOLS));
    const reasoning = request.input
      .flatMap((m) => m.content)
      .find((p) => p.type === 'reasoning');

    expect(reasoning).toEqual({
      type: 'reasoning',
      text: 'The user wants current weather.',
      signature: 'thought_sig_abcd1234',
    });
    // Modelled, not parked — nothing left over.
    expect(request.passthrough?.__gemini_unmapped_steps).toBeUndefined();
  });

  it('groups the thought into the assistant turn, ahead of the call', () => {
    // Ordering is what the API validates: the thought has to precede the call it
    // explains.
    const { request, stream } = decodeInteractionsBody(loadFixture('gemini', TOOLS));
    const { body } = encodeInteractionsBody(request, stream);

    expect((body.input as Record<string, unknown>[]).map((s) => s.type)).toEqual([
      'user_input',
      'thought',
      'function_call',
      'function_result',
    ]);
  });

  it('still parks a native tool step, which the IR has no arm for', () => {
    const { request } = decodeInteractionsBody({
      model: 'm',
      input: [
        { type: 'user_input', content: [{ type: 'text', text: 'x' }] },
        { type: 'google_search_call', id: 's1', arguments: { queries: ['x'] } },
      ],
    });

    expect(request.passthrough?.__gemini_unmapped_steps).toEqual([
      { index: 1, step: expect.objectContaining({ type: 'google_search_call' }) },
    ]);
  });
});

describe('interactions request — tools', () => {
  it('reads a flat tool list, with no functionDeclarations grouping', () => {
    const { request } = decodeInteractionsBody(loadFixture('gemini', TOOLS));
    expect(request.tools).toEqual([
      {
        type: 'function',
        name: 'get_weather',
        description: 'Get the current weather for a city.',
        parameters: expect.objectContaining({ type: 'object' }),
      },
    ]);
  });

  it('separates native tools into passthrough rather than dropping them', () => {
    const { request } = decodeInteractionsBody({
      model: 'm',
      input: 'x',
      tools: [
        { type: 'function', name: 'f' },
        { type: 'google_search' },
        { type: 'code_execution' },
      ],
    });

    expect(request.tools).toHaveLength(1);
    expect(request.passthrough?.__gemini_native_tools).toEqual([
      { type: 'google_search' },
      { type: 'code_execution' },
    ]);
  });

  it('reads tool_choice out of generation_config', () => {
    const cases: [unknown, unknown][] = [
      ['auto', 'auto'],
      ['none', 'none'],
      ['any', 'required'],
      // `validated` adds checking the IR cannot express; the intent is the same.
      ['validated', 'required'],
      [
        { allowed_tools: { mode: 'any', tools: ['my_tool'] } },
        { type: 'function', name: 'my_tool' },
      ],
    ];

    for (const [wire, expected] of cases) {
      const { request } = decodeInteractionsBody({
        model: 'm',
        input: 'x',
        generation_config: { tool_choice: wire },
      });
      expect(request.tool_choice).toEqual(expected);
    }
  });
});

describe('interactions request — generation_config', () => {
  it('maps thinking_level straight onto reasoning.effort', () => {
    // A direct match, unlike generateContent which only speaks token budgets.
    const { request } = decodeInteractionsBody({
      model: 'm',
      input: 'x',
      generation_config: { thinking_level: 'minimal', thinking_summaries: 'auto' },
    });
    expect(request.reasoning).toEqual({ effort: 'minimal', summary: 'auto' });
  });

  it('reads the three surviving knobs', () => {
    const { request } = decodeInteractionsBody({
      model: 'm',
      input: 'x',
      generation_config: {
        max_output_tokens: 256,
        seed: 7,
        stop_sequences: ['END'],
      },
    });
    expect(request.max_output_tokens).toBe(256);
    expect(request.seed).toBe(7);
    expect(request.stop).toEqual(['END']);
  });

  it('reads the lifecycle fields', () => {
    const { request } = decodeInteractionsBody({
      model: 'm',
      input: 'x',
      store: true,
      background: true,
      previous_interaction_id: 'v1_abc',
    });
    expect(request.store).toBe(true);
    expect(request.background).toBe(true);
    // The IR takes the neutral name.
    expect(request.previous_response_id).toBe('v1_abc');
  });

  it('keeps unknown top-level fields verbatim', () => {
    const { request } = decodeInteractionsBody({
      model: 'm',
      input: 'x',
      service_tier: 'standard',
      labels: { team: 'core' },
    });
    expect(request.passthrough).toMatchObject({
      service_tier: 'standard',
      labels: { team: 'core' },
    });
  });
});

describe('interactions request — encode', () => {
  const base: HelixRequest = {
    model: 'gemini-3.6-flash',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
  };

  it('puts the model in the body and omits stream when false', () => {
    const { body } = encodeInteractionsBody(base, false);
    expect(body.model).toBe('gemini-3.6-flash');
    // Emitting `stream: false` would make every body differ from the one sent.
    expect(body.stream).toBeUndefined();
  });

  it('sets stream in the body, not a verb or a query flag', () => {
    expect(encodeInteractionsBody(base, true).body.stream).toBe(true);
  });

  it('flattens one message into several steps', () => {
    const { body } = encodeInteractionsBody(
      {
        ...base,
        input: [
          {
            role: 'assistant',
            content: [
              { type: 'input_text', text: 'Let me check.' },
              {
                type: 'tool_call',
                id: 'call_1',
                name: 'get_weather',
                arguments: { city: 'Paris' },
              },
            ],
          },
        ],
      },
      false,
    );

    // Text first as a model_output, then the call as its own sibling step.
    expect(body.input).toEqual([
      { type: 'model_output', content: [{ type: 'text', text: 'Let me check.' }] },
      {
        type: 'function_call',
        id: 'call_1',
        name: 'get_weather',
        arguments: { city: 'Paris' },
      },
    ]);
  });

  it('serialises raw_arguments when only the string form is present', () => {
    const { body } = encodeInteractionsBody(
      {
        ...base,
        input: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_call',
                id: 'c1',
                name: 'f',
                arguments: null,
                raw_arguments: '{"city":"Paris"}',
              },
            ],
          },
        ],
      },
      false,
    );
    expect((body.input as Record<string, unknown>[])[0]?.arguments).toEqual({
      city: 'Paris',
    });
  });

  it('types a file part by its mime type, which the shape demands', () => {
    const { body } = encodeInteractionsBody(
      {
        ...base,
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_file', file_id: 'files/x', mime_type: 'image/png' },
            ],
          },
        ],
      },
      false,
    );
    expect(body.input).toEqual([
      {
        type: 'user_input',
        content: [{ type: 'image', mime_type: 'image/png', uri: 'files/x' }],
      },
    ]);
  });

  it('warns rather than guessing when a file has no mime type', () => {
    const { warnings } = encodeInteractionsBody(
      {
        ...base,
        input: [
          { role: 'user', content: [{ type: 'input_file', file_id: 'files/x' }] },
        ],
      },
      false,
    );
    expect(warnings.map((w) => w.code)).toContain('unsupported_content');
  });

  it('warns for every sampling control, because this surface has none', () => {
    // The finding that made this file necessary: generation_config has no
    // temperature, top_p, top_k, candidate_count or penalties.
    const { warnings } = encodeInteractionsBody(
      {
        ...base,
        temperature: 0.5,
        top_p: 0.9,
        top_k: 40,
        n: 2,
        presence_penalty: 0.1,
        frequency_penalty: 0.2,
      },
      false,
    );

    expect(warnings.filter((w) => w.code === 'unsupported_param')).toHaveLength(6);
    expect(warnings.map((w) => w.param).sort()).toEqual([
      'frequency_penalty',
      'n',
      'presence_penalty',
      'temperature',
      'top_k',
      'top_p',
    ]);
  });

  it('throws instead of warning when told to', () => {
    expect(() =>
      encodeInteractionsBody({ ...base, temperature: 0.5 }, false, {
        onUnsupported: 'throw',
      }),
    ).toThrow();
  });

  it('strips schema keys Gemini rejects, on this surface too', () => {
    const { body, warnings } = encodeInteractionsBody(
      {
        ...base,
        tools: [
          {
            type: 'function',
            name: 'f',
            parameters: {
              type: 'object',
              additionalProperties: false,
              $schema: 'http://json-schema.org/draft-07/schema#',
            },
          },
        ],
      },
      false,
    );

    const tool = (body.tools as Record<string, unknown>[])[0];
    expect(tool?.parameters).toEqual({ type: 'object' });
    expect(warnings.map((w) => w.code)).toContain('lossy_conversion');
  });

  it('asks for structured output through the text arm, not a json one', () => {
    const schema = {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    };
    const { body } = encodeInteractionsBody(
      { ...base, text: { format: { type: 'json_schema', name: 'event', schema } } },
      false,
    );

    // `mime_type` is what selects JSON; the schema is inert without it.
    expect(body.response_format).toEqual({
      type: 'text',
      mime_type: 'application/json',
      schema,
    });
  });

  it('never emits a json discriminator, which the API has no arm for', () => {
    // A literal that slips in easily, so deny it by name.
    const { body } = encodeInteractionsBody(
      {
        ...base,
        text: { format: { type: 'json_schema', name: 'event', schema: { type: 'object' } } },
      },
      false,
    );
    expect(JSON.stringify(body)).not.toContain('"type":"json"');
  });

  it('warns that the schema name is dropped, as generateContent does', () => {
    const { warnings } = encodeInteractionsBody(
      {
        ...base,
        text: { format: { type: 'json_schema', name: 'event', schema: { type: 'object' } } },
      },
      false,
    );
    const name = warnings.find((w) => w.param === 'text.format.name');
    expect(name?.code).toBe('lossy_conversion');
    expect(name?.message).toContain('event');
  });

  it('expresses schema-less JSON with the mime type alone', () => {
    // The arriving shape when an OpenAI client sent
    // `response_format: { type: 'json_object' }`.
    const { body, warnings } = encodeInteractionsBody(
      { ...base, text: { format: { type: 'json_object' } } },
      false,
    );

    expect(body.response_format).toEqual({
      type: 'text',
      mime_type: 'application/json',
    });
    // Nothing was lost, so nothing to report.
    expect(warnings).toEqual([]);
  });

  it('leaves the mime type off plain text, which is the default', () => {
    const { body } = encodeInteractionsBody(
      { ...base, text: { format: { type: 'text' } } },
      false,
    );
    expect(body.response_format).toEqual({ type: 'text' });
  });

  it('does not leak its private passthrough keys onto the wire', () => {
    const { body } = encodeInteractionsBody(
      {
        ...base,
        passthrough: {
          __gemini_unmapped_steps: [],
          __gemini_native_tools: [],
          service_tier: 'standard',
        },
      },
      false,
    );

    expect(body.__gemini_unmapped_steps).toBeUndefined();
    expect(body.__gemini_native_tools).toBeUndefined();
    expect(body.service_tier).toBe('standard');
  });
});

describe('interactions request — response_format', () => {
  const SCHEMA = {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  };

  const cases: {
    label: string;
    wire: Record<string, unknown>;
    ir: HelixResponseFormat;
    back: Record<string, unknown>;
  }[] = [
    {
      label: 'a schema, which the mime type is what activates',
      wire: { type: 'text', mime_type: 'application/json', schema: SCHEMA },
      ir: { type: 'json_schema', name: 'response', schema: SCHEMA },
      back: { type: 'text', mime_type: 'application/json', schema: SCHEMA },
    },
    {
      label: 'the mime type on its own, which is schema-less JSON',
      wire: { type: 'text', mime_type: 'application/json' },
      ir: { type: 'json_object' },
      back: { type: 'text', mime_type: 'application/json' },
    },
    {
      label: 'an explicit text/plain',
      wire: { type: 'text', mime_type: 'text/plain' },
      ir: { type: 'text' },
      // The default, so it comes back implied rather than restated.
      back: { type: 'text' },
    },
    {
      label: 'a bare text format',
      wire: { type: 'text' },
      ir: { type: 'text' },
      back: { type: 'text' },
    },
  ];

  for (const { label, wire, ir, back } of cases) {
    it(`reads ${label}`, () => {
      const { request } = decodeInteractionsBody({
        model: 'm',
        input: 'hi',
        response_format: wire,
      });
      expect(request.text?.format).toEqual(ir);
    });

    it(`writes ${label} back out`, () => {
      const { body } = encodeInteractionsBody(
        { model: 'm', input: [], text: { format: ir } },
        false,
      );
      expect(body.response_format).toEqual(back);
    });
  }

  it('survives the round trip the decoder used to break', () => {
    // `encode(decode(x)) !== x` within one dialect: the decoder accepted the
    // valid shape and the encoder could not rebuild it.
    const wire = {
      model: 'gemini-3.6-flash',
      input: 'Alice and Bob are going to a science fair on Friday.',
      response_format: { type: 'text', mime_type: 'application/json', schema: SCHEMA },
    };
    const { request, stream } = decodeInteractionsBody(wire);
    const { body } = encodeInteractionsBody(request, stream);

    expect(body.response_format).toEqual(wire.response_format);
  });

});

describe('interactions request — round trip', () => {
  it('survives decode → encode unchanged', () => {
    // The case the parked steps exist for: nothing shortened, nothing reordered.
    const wire = loadFixture('gemini', TOOLS);
    const { request, stream } = decodeInteractionsBody(wire);
    const { body } = encodeInteractionsBody(request, stream);

    expect(body.input).toEqual(wire.input);
    expect(body.model).toBe(wire.model);
    expect(body.tools).toEqual(wire.tools);
    expect(body.generation_config).toEqual(wire.generation_config);
  });

  it('round-trips the simple fixture', () => {
    const wire = loadFixture('gemini', 'interactions-simple.request.json');
    const { request, stream } = decodeInteractionsBody(wire);
    const { body } = encodeInteractionsBody(request, stream);

    expect(body).toEqual({
      model: 'gemini-3.6-flash',
      // The bare string is normalised into its explicit step form.
      input: [
        { type: 'user_input', content: [{ type: 'text', text: 'Say hello in 3 words.' }] },
      ],
      system_instruction: 'Be concise.',
      generation_config: { max_output_tokens: 100 },
    });
  });

  it('restores native tools when going back to the same surface', () => {
    const wire = {
      model: 'm',
      input: 'x',
      tools: [{ type: 'function', name: 'f' }, { type: 'google_search' }],
    };
    const { request, stream } = decodeInteractionsBody(wire);
    const { body } = encodeInteractionsBody(request, stream);

    expect(body.tools).toEqual([
      { type: 'function', name: 'f' },
      { type: 'google_search' },
    ]);
  });
});
