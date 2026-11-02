import { describe, it, expect } from 'vitest';
import { openaiDialect, geminiDialect, anthropicDialect } from '../../src/dialects/index.js';
import type { Dialect } from '../../src/dialects/index.js';
import type {
  HelixRequest,
  InputToolCall,
  InputToolResult,
  OutputToolCall,
  WireRequest,
  WireResponse,
} from '../../src/core/index.js';
import { loadFixture } from '../helpers/fixtures.js';
import { generation } from '../helpers/ir.js';

/**
 * Cross-dialect translation — the milestone this whole design exists for.
 *
 * A client speaks one format, a provider speaks another, and the request and
 * response cross the IR in both directions:
 *
 *   client wire → decodeRequest → IR → encodeRequest → provider wire
 *   provider wire → decodeResponse → IR → encodeResponse → client wire
 *
 * Every combination runs here, including each dialect against itself, **with no
 * network, no credentials and no transport** — the point being that if the IR is
 * wrong we find out in milliseconds rather than after wiring up HTTP.
 *
 * Table-driven over `from × to × case`, which is what the identically named
 * fixtures in each dialect folder were for.
 */

interface Adapter {
  dialect: Dialect;
  /** Builds the inbound HTTP request a client of this dialect would send. */
  request(fixture: string): WireRequest;
  /** The upstream HTTP response this provider would answer with. */
  response(fixture: string): WireResponse;
}

const adapters: Record<'openai' | 'gemini' | 'anthropic', Adapter> = {
  openai: {
    dialect: openaiDialect,
    request: (fixture) => ({
      method: 'POST',
      path: '/v1/chat/completions',
      body: loadFixture('openai', `${fixture}.request.json`),
    }),
    response: (fixture) => ({
      status: 200,
      body: loadFixture('openai', `${fixture}.response.json`),
    }),
  },
  gemini: {
    dialect: geminiDialect,
    request: (fixture) => ({
      method: 'POST',
      path: '/v1beta/models/gemini-3.6-flash:generateContent',
      body: loadFixture('gemini', `${fixture}.request.json`),
    }),
    response: (fixture) => ({
      status: 200,
      body: loadFixture('gemini', `${fixture}.response.json`),
    }),
  },
  anthropic: {
    dialect: anthropicDialect,
    request: (fixture) => ({
      method: 'POST',
      path: '/v1/messages',
      body: loadFixture('anthropic', `${fixture}.request.json`),
    }),
    response: (fixture) => ({
      status: 200,
      body: loadFixture('anthropic', `${fixture}.response.json`),
    }),
  },
};

const NAMES = ['openai', 'gemini', 'anthropic'] as const;
const FIXTURES = ['simple', 'tool-roundtrip'] as const;

/** Every from × to × case combination. */
const matrix = NAMES.flatMap((from) =>
  NAMES.flatMap((to) => FIXTURES.map((fixture) => ({ from, to, fixture }))),
);

describe('cross-dialect translation', () => {
  it.each(matrix)(
    '$fixture: $from client → $to provider → $from client',
    ({ from, to, fixture }) => {
      const client = adapters[from];
      const provider = adapters[to];

      // ── inbound: client format → IR ──
      const inbound = client.request(fixture);
      const decoded = client.dialect.decodeRequest(inbound);
      expect(decoded.source.dialect).toBe(from);

      // ── outbound: IR → provider format ──
      const encoded = provider.dialect.encodeRequest(decoded);
      expect(encoded.wire.method).toBe('POST');
      expect(encoded.wire.path).not.toContain('http');

      // ── upstream reply: provider format → IR ──
      // Not unwrapped: a proxy passes the DecodedResponse straight through, since
      // it does not necessarily know which operation it is relaying. Only the SDK,
      // which always does, narrows with `expectOperation`.
      const ir = provider.dialect.decodeResponse(
        provider.response(fixture),
        decoded,
      );

      // ── back to the client: IR → client format ──
      const outbound = client.dialect.encodeResponse(ir, decoded);
      expect(outbound.status).toBe(200);

      // The reply must be shaped for the dialect that asked, never the one that
      // answered. This is what makes a client SDK recognise it.
      const body = outbound.body as Record<string, unknown>;
      if (from === 'openai') {
        expect(body.object).toBe('chat.completion');
        expect(body.candidates).toBeUndefined();
      } else if (from === 'gemini') {
        expect(body.candidates).toBeDefined();
        expect(body.object).toBeUndefined();
      } else {
        expect(body.type).toBe('message');
        expect(body.object).toBeUndefined();
        expect(body.candidates).toBeUndefined();
      }
    },
  );
});

describe('cross-dialect — the IR really is a pivot', () => {
  it('produces near-identical IR from two different wire formats', () => {
    // The same conversation, expressed by two providers, decoded independently.
    const fromOpenAI = openaiDialect.decodeRequest(
      adapters.openai.request('simple'),
    );
    const fromGemini = geminiDialect.decodeRequest(
      adapters.gemini.request('simple'),
    );

    if (
      fromOpenAI.operation !== 'responses.create' ||
      fromGemini.operation !== 'responses.create'
    ) {
      expect.unreachable('both fixtures are generation requests');
      return;
    }

    const fromAnthropic = anthropicDialect.decodeRequest(
      adapters.anthropic.request('simple'),
    );
    if (fromAnthropic.operation !== 'responses.create') {
      expect.unreachable('generation request');
      return;
    }

    // Everything agrees except the model id, which is genuinely different.
    expect(fromOpenAI.request.input).toEqual(fromGemini.request.input);
    expect(fromOpenAI.request.input).toEqual(fromAnthropic.request.input);
    expect(fromOpenAI.request.instructions).toBe(fromGemini.request.instructions);
    expect(fromOpenAI.request.instructions).toBe(fromAnthropic.request.instructions);
    expect(fromOpenAI.request.temperature).toBe(fromGemini.request.temperature);
    expect(fromOpenAI.request.temperature).toBe(fromAnthropic.request.temperature);
    expect(fromOpenAI.request.max_output_tokens).toBe(
      fromGemini.request.max_output_tokens,
    );
    expect(fromOpenAI.request.max_output_tokens).toBe(
      fromAnthropic.request.max_output_tokens,
    );
  });

  it('does not translate model names — that is the caller\'s job', () => {
    // Deliberate: Helix maps formats, not model catalogues. Sending an OpenAI
    // request to Gemini yields a Gemini-shaped call for `gpt-4o-mini`, and
    // choosing an equivalent model is a policy decision for Axium.
    const decoded = openaiDialect.decodeRequest(adapters.openai.request('simple'));
    const { wire } = geminiDialect.encodeRequest(decoded);

    expect(wire.path).toBe('/v1beta/models/gpt-4o-mini:generateContent');
  });
});

describe('cross-dialect — tool calls survive the round trip', () => {
  it('carries a tool call and its result from OpenAI to Gemini', () => {
    const decoded = openaiDialect.decodeRequest(
      adapters.openai.request('tool-roundtrip'),
    );
    const { wire } = geminiDialect.encodeRequest(decoded);
    const body = wire.body as Record<string, any>;

    // The `tool` role is gone; the result is a functionResponse in a user turn.
    expect(body.contents[1].role).toBe('model');
    expect(body.contents[1].parts[0].functionCall).toEqual({
      name: 'get_weather',
      args: { city: 'Paris', unit: 'celsius' },
    });
    expect(body.contents[2].parts[0].functionResponse).toEqual({
      name: 'get_weather',
      response: { temp: 18, conditions: 'cloudy' },
    });
  });

  it('carries a tool call and its result from Gemini to OpenAI', () => {
    const decoded = geminiDialect.decodeRequest(
      adapters.gemini.request('tool-roundtrip'),
    );
    const { wire } = openaiDialect.encodeRequest(decoded);
    const messages = (wire.body as Record<string, any>).messages;

    // A synthesised id makes the OpenAI shape expressible at all, since Gemini
    // sent none.
    const toolCallId = messages[1].tool_calls[0].id;
    expect(toolCallId).toBeTruthy();
    expect(messages[2]).toEqual({
      role: 'tool',
      tool_call_id: toolCallId,
      content: '{"temp":18,"conditions":"cloudy"}',
    });

    // Arguments become a JSON string, because that is OpenAI's wire form.
    expect(messages[1].tool_calls[0].function.arguments).toBe(
      '{"city":"Paris","unit":"celsius"}',
    );
  });

  it('returns a tool call from a Gemini provider to an OpenAI client', () => {
    // The response direction, where the provider decides to call a tool and the
    // client has to be able to act on it.
    const decoded = openaiDialect.decodeRequest(
      adapters.openai.request('tool-roundtrip'),
    );
    const ir = geminiDialect.decodeResponse(
      adapters.gemini.response('tool-roundtrip'),
      decoded,
    );

    // Gemini said "STOP"; the IR says tool_use.
    expect(generation(ir).finish_reason).toBe('tool_use');

    const body = openaiDialect.encodeResponse(ir, decoded).body as Record<
      string,
      any
    >;
    expect(body.choices[0].finish_reason).toBe('tool_calls');
    expect(body.choices[0].message.tool_calls[0].function).toEqual({
      name: 'get_weather',
      arguments: '{"city":"Paris","unit":"celsius"}',
    });
  });

  it('keeps correlation intact even though the original id does not survive', () => {
    // A real, documented loss: routing through Gemini discards the provider id,
    // because Gemini correlates by name and has nowhere to put one. What must
    // survive is the *link* between a call and its result — and it does, via a
    // freshly synthesised id.
    const original = openaiDialect.decodeRequest(
      adapters.openai.request('tool-roundtrip'),
    );
    const asGemini = geminiDialect.encodeRequest(original).wire;
    const backToIr = geminiDialect.decodeRequest({
      method: 'POST',
      path: '/v1beta/models/gpt-4o-mini:generateContent',
      body: asGemini.body,
    });

    if (
      original.operation !== 'responses.create' ||
      backToIr.operation !== 'responses.create'
    ) {
      expect.unreachable('generation requests');
      return;
    }

    const originalCall = original.request.input[1]?.content[0] as InputToolCall;
    const rebuiltCall = backToIr.request.input[1]?.content[0] as InputToolCall;
    const rebuiltResult = backToIr.request.input[2]?.content[0] as InputToolResult;

    // The id changed...
    expect(originalCall.id).toBe('call_9RkT2mQ1');
    expect(rebuiltCall.id).not.toBe(originalCall.id);
    // ...but the pairing did not, which is what actually matters.
    expect(rebuiltResult.tool_call_id).toBe(rebuiltCall.id);
    expect(rebuiltCall.name).toBe(originalCall.name);
    expect(rebuiltCall.arguments).toEqual(originalCall.arguments);
  });
});

describe('cross-dialect — fidelity loss is reported, never silent', () => {
  it('warns when translating an OpenAI tool schema to Gemini', () => {
    // Expected, not a bug: OpenAI's own structured-output docs recommend
    // `additionalProperties: false`, and Gemini rejects the request on it.
    const decoded = openaiDialect.decodeRequest(
      adapters.openai.request('tool-roundtrip'),
    );
    const { warnings } = geminiDialect.encodeRequest(decoded);

    expect(warnings.length).toBeGreaterThan(0);
    const params = warnings.map((w) => w.param);
    expect(params).toContain('schema');
    expect(params).toContain('parallel_tool_calls');
  });

  it('warns about nothing when the dialects match', () => {
    for (const name of NAMES) {
      const adapter = adapters[name];
      for (const fixture of FIXTURES) {
        const decoded = adapter.dialect.decodeRequest(adapter.request(fixture));
        const { warnings } = adapter.dialect.encodeRequest(decoded);
        expect(warnings, `${name}/${fixture}`).toEqual([]);
      }
    }
  });

  it('can be made to throw instead of warn', () => {
    const decoded = openaiDialect.decodeRequest(
      adapters.openai.request('tool-roundtrip'),
    );
    expect(() =>
      geminiDialect.encodeRequest(decoded, { onUnsupported: 'throw' }),
    ).toThrow();
  });

  it('carries top_k from Gemini to OpenAI as a warning, not a silent drop', () => {
    const decoded = geminiDialect.decodeRequest({
      method: 'POST',
      path: '/v1beta/models/gemini-3.6-flash:generateContent',
      body: { contents: [], generationConfig: { topK: 40 } },
    });
    if (decoded.operation !== 'responses.create') return;

    // The IR held it, because it is a superset of both wires...
    expect(decoded.request.top_k).toBe(40);

    // ...and OpenAI cannot express it, so the caller is told.
    const { warnings } = openaiDialect.encodeRequest(decoded);
    expect(warnings.map((w) => w.param)).toContain('top_k');
  });
});

describe('cross-dialect — errors reach the client in its own shape', () => {
  it('turns a Gemini failure into an OpenAI error', () => {
    const decoded = openaiDialect.decodeRequest(adapters.openai.request('simple'));

    let clientError: WireResponse | undefined;
    try {
      geminiDialect.decodeResponse(
        { status: 400, body: loadFixture('gemini', 'auth-error.response.json') },
        decoded,
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      // Gemini reported HTTP 400 INVALID_ARGUMENT; it is really an auth failure.
      clientError = openaiDialect.encodeError(err as never);
    }

    // The OpenAI client sees an OpenAI-shaped error, with the corrected meaning.
    expect(clientError?.status).toBe(400);
    expect((clientError?.body as any).error.code).toBe('invalid_api_key');
  });

  it('turns an OpenAI rate limit into a Gemini error', () => {
    const decoded = geminiDialect.decodeRequest(adapters.gemini.request('simple'));

    let clientError: WireResponse | undefined;
    try {
      openaiDialect.decodeResponse(
        { status: 429, body: loadFixture('openai', 'rate-limit.error.json') },
        decoded,
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      clientError = geminiDialect.encodeError(err as never);
    }

    expect(clientError?.status).toBe(429);
    expect((clientError?.body as any).error.status).toBe('RESOURCE_EXHAUSTED');
  });
});

describe('cross-dialect — text survives every route', () => {
  it.each(matrix.filter((m) => m.fixture === 'simple'))(
    'answer text arrives intact: $from ← $to',
    ({ from, to }) => {
      const client = adapters[from];
      const provider = adapters[to];

      const decoded = client.dialect.decodeRequest(client.request('simple'));
      const ir = provider.dialect.decodeResponse(
        provider.response('simple'),
        decoded,
      );

      const response = generation(ir);
      expect(response.output_text).toBe('Echo: Say hello in 3 words.');
      expect(response.finish_reason).toBe('end_turn');
      expect(response.usage.total_tokens).toBeGreaterThan(0);

      // And it is readable in the client's own shape.
      const body = client.dialect.encodeResponse(ir, decoded).body as Record<
        string,
        any
      >;
      const text =
        from === 'openai'
          ? body.choices[0].message.content
          : from === 'gemini'
            ? body.candidates[0].content.parts[0].text
            : body.content[0].text;
      expect(text).toBe('Echo: Say hello in 3 words.');
    },
  );
});

/** A stray guard: the matrix must actually cover every combination. */
describe('cross-dialect — coverage', () => {
  it('runs all from × to × case combinations', () => {
    expect(matrix).toHaveLength(NAMES.length * NAMES.length * FIXTURES.length);
    // Every ordered pair of distinct dialects, once per fixture.
    expect(matrix.filter((m) => m.from !== m.to)).toHaveLength(
      NAMES.length * (NAMES.length - 1) * FIXTURES.length,
    );
  });

  it('accepts a HelixRequest built by hand, with no dialect involved', () => {
    // Proof the IR is a usable contract in its own right: Axium can construct one
    // directly rather than always decoding some client's wire format.
    const request: HelixRequest = {
      model: 'gemini-3.6-flash',
      instructions: 'Be terse.',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
      temperature: 0.2,
    };

    const { wire, warnings } = geminiDialect.encodeRequest({
      operation: 'responses.create',
      stream: false,
      request,
      source: { dialect: 'gemini', surface: 'gemini.generate' },
    });

    expect(warnings).toEqual([]);
    const body = wire.body as Record<string, any>;
    expect(body.systemInstruction.parts[0].text).toBe('Be terse.');
    expect(body.generationConfig.temperature).toBe(0.2);
  });
});

describe('cross-dialect — reaching the Interactions surface', () => {
  const INTERACTIONS = { surface: 'gemini.interactions' } as const;

  it('sends an OpenAI chat request to Interactions', () => {
    // The case `EncodeOptions.surface` was added for: the client never mentions
    // Gemini, let alone which of its two APIs to use.
    const op = openaiDialect.decodeRequest(adapters.openai.request('simple'));
    const { wire } = geminiDialect.encodeRequest(op, INTERACTIONS);

    expect(wire.path).toBe('/v1beta/interactions');
    const body = wire.body as Record<string, unknown>;
    // The model moves into the body, and the messages flatten into steps.
    expect(body.model).toBe('gpt-4o-mini');
    expect(body.input).toEqual([
      {
        type: 'user_input',
        content: [{ type: 'text', text: 'Say hello in 3 words.' }],
      },
    ]);
    expect(body.system_instruction).toBe('Be concise.');
  });

  it('warns about the sampling controls OpenAI clients always send', () => {
    // `temperature` is in virtually every OpenAI request, so this is the common
    // path rather than an edge case — silence here would be the real failure.
    const op = openaiDialect.decodeRequest(adapters.openai.request('simple'));
    const { warnings } = geminiDialect.encodeRequest(op, INTERACTIONS);

    expect(warnings.map((w) => w.param)).toContain('temperature');
    expect(warnings.every((w) => w.code === 'unsupported_param')).toBe(true);
  });

  it('does not warn about sampling on the older surface', () => {
    // Proof the warnings above are about the surface, not about Gemini.
    const op = openaiDialect.decodeRequest(adapters.openai.request('simple'));
    const { warnings } = geminiDialect.encodeRequest(op);

    expect(warnings.map((w) => w.param)).not.toContain('temperature');
  });

  it('carries structured output from OpenAI to Interactions', () => {
    // The case Axium hit: the schema arrived intact and left as a discriminator
    // the API has no arm for, so the model answered in prose.
    const schema = {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    };
    const wire = adapters.openai.request('simple');
    (wire.body as Record<string, unknown>).response_format = {
      type: 'json_schema',
      json_schema: { name: 'event', schema },
    };

    const op = openaiDialect.decodeRequest(wire);
    const { wire: out } = geminiDialect.encodeRequest(op, INTERACTIONS);
    const body = out.body as Record<string, unknown>;

    // Google asks for JSON through the *text* arm; `mime_type` is what selects it.
    expect(body.response_format).toEqual({
      type: 'text',
      mime_type: 'application/json',
      schema,
    });
  });

  it('carries a schema-less json_object from OpenAI to Interactions', () => {
    // Used to be dropped outright, on the false grounds that the surface had no
    // schema-less mode. The mime type on its own is exactly that mode.
    const wire = adapters.openai.request('simple');
    (wire.body as Record<string, unknown>).response_format = { type: 'json_object' };

    const op = openaiDialect.decodeRequest(wire);
    const { wire: out } = geminiDialect.encodeRequest(op, INTERACTIONS);

    expect((out.body as Record<string, unknown>).response_format).toEqual({
      type: 'text',
      mime_type: 'application/json',
    });
  });

  it('carries a tool call from OpenAI to Interactions as sibling steps', () => {
    // The structural difference, end to end: what OpenAI nests inside a message
    // becomes a flat run of steps.
    const op = openaiDialect.decodeRequest(
      adapters.openai.request('tool-roundtrip'),
    );
    const { wire } = geminiDialect.encodeRequest(op, INTERACTIONS);
    const steps = (wire.body as Record<string, unknown>).input as Record<
      string,
      unknown
    >[];

    expect(steps.map((s) => s.type)).toEqual([
      'user_input',
      'function_call',
      'function_result',
    ]);
    // OpenAI's id survives, because this surface has somewhere to put it —
    // asymmetry 1 does not apply.
    expect(steps[1]?.id).toBe(steps[2]?.call_id);
  });

  it('returns an Interactions answer to an OpenAI client', () => {
    // The full loop: OpenAI in, Interactions upstream, OpenAI out.
    const op = openaiDialect.decodeRequest(adapters.openai.request('simple'));
    const ir = geminiDialect.decodeResponse(
      {
        status: 200,
        body: loadFixture('gemini', 'interactions-simple.response.json'),
      },
      { ...op, source: { dialect: 'gemini', surface: 'gemini.interactions' } },
    );

    expect(ir.operation).toBe('responses.create');
    if (ir.operation !== 'responses.create') return;

    const client = openaiDialect.encodeResponse(ir, op);
    expect(client.body).toMatchObject({ object: 'chat.completion' });
    expect(JSON.stringify(client.body)).toContain('Say hello in 3 words.');
  });

  it('carries a tool call from Interactions back to an OpenAI client', () => {
    const op = openaiDialect.decodeRequest(adapters.openai.request('simple'));
    const ir = geminiDialect.decodeResponse(
      {
        status: 200,
        body: loadFixture('gemini', 'interactions-tool-roundtrip.response.json'),
      },
      { ...op, source: { dialect: 'gemini', surface: 'gemini.interactions' } },
    );
    if (ir.operation !== 'responses.create') return expect.unreachable();

    const call = ir.response.output[0]?.content.find(
      (p): p is OutputToolCall => p.type === 'tool_call',
    );
    // Gemini's own id, not a synthesised one.
    expect(call?.id).toBe('call_98231');
    expect(ir.response.finish_reason).toBe('tool_use');

    const client = openaiDialect.encodeResponse(ir, op);
    // OpenAI reports the same event with its own finish reason.
    expect(JSON.stringify(client.body)).toContain('tool_calls');
  });

  it('translates between the two Gemini surfaces', () => {
    // Same dialect, both directions, which is the migration path for a caller
    // moving off generateContent.
    const fromGenerate = geminiDialect.decodeRequest(
      adapters.gemini.request('simple'),
    );
    const toInteractions = geminiDialect.encodeRequest(fromGenerate, INTERACTIONS);
    expect(toInteractions.wire.path).toBe('/v1beta/interactions');

    const back = geminiDialect.decodeRequest({
      method: 'POST',
      path: '/v1beta/interactions',
      body: toInteractions.wire.body,
    });
    const toGenerate = geminiDialect.encodeRequest(back, {
      surface: 'gemini.generate',
    });

    expect(toGenerate.wire.path).toContain(':generateContent');
    // The prompt text survives both crossings.
    expect(JSON.stringify(toGenerate.wire.body)).toContain('Say hello in 3 words.');
  });
});

describe('cross-dialect — Anthropic on either end', () => {
  it('carries a tool call and its result from OpenAI to Anthropic', () => {
    const decoded = openaiDialect.decodeRequest(
      adapters.openai.request('tool-roundtrip'),
    );
    const { wire, warnings } = anthropicDialect.encodeRequest(decoded);
    const body = wire.body as Record<string, any>;

    // `parallel_tool_calls: true` is the default here and needs no field; the
    // one thing to report is the `max_tokens` the OpenAI fixture never set.
    expect(warnings.map((w) => w.param)).toEqual(['max_output_tokens']);
    // The `tool` role is gone; the result is a tool_result block in a user turn,
    // and the id came along because Anthropic correlates by id like OpenAI.
    expect(body.messages[1]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'call_9RkT2mQ1',
          name: 'get_weather',
          input: { city: 'Paris', unit: 'celsius' },
        },
      ],
    });
    expect(body.messages[2]).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call_9RkT2mQ1',
          content: '{"temp":18,"conditions":"cloudy"}',
        },
      ],
    });
    expect(body.tools[0].input_schema).toEqual(
      (adapters.openai.request('tool-roundtrip').body as any).tools[0].function.parameters,
    );
    expect(body.tool_choice).toEqual({ type: 'auto' });
  });

  it('carries a tool call and its result from Anthropic to Gemini, by name', () => {
    const decoded = anthropicDialect.decodeRequest(
      adapters.anthropic.request('tool-roundtrip'),
    );
    const { wire } = geminiDialect.encodeRequest(decoded);
    const body = wire.body as Record<string, any>;

    // Gemini has no ids; the name recovered at decode time is what it needs.
    expect(body.contents[2].parts[0].functionResponse).toEqual({
      name: 'get_weather',
      response: { temp: 18, conditions: 'cloudy' },
    });
  });

  it('returns a tool call from an Anthropic provider to an OpenAI client', () => {
    const decoded = openaiDialect.decodeRequest(
      adapters.openai.request('tool-roundtrip'),
    );
    const ir = anthropicDialect.decodeResponse(
      adapters.anthropic.response('tool-roundtrip'),
      decoded,
    );
    const body = openaiDialect.encodeResponse(ir, decoded).body as Record<string, any>;

    expect(body.choices[0].finish_reason).toBe('tool_calls');
    // Serialised, because OpenAI's wire form is a string. No original string
    // existed, so key order follows the object.
    expect(body.choices[0].message.tool_calls[0].function).toEqual({
      name: 'get_weather',
      arguments: '{"city":"Paris","unit":"celsius"}',
    });
  });

  it('returns a refusal from an Anthropic provider to an OpenAI client, with words', () => {
    // Anthropic puts the words in stop_details; OpenAI expects them in
    // message.refusal. The IR's optional refusal part is what connects the two.
    const decoded = openaiDialect.decodeRequest(adapters.openai.request('simple'));
    const ir = anthropicDialect.decodeResponse(
      adapters.anthropic.response('refusal'),
      decoded,
    );
    const body = openaiDialect.encodeResponse(ir, decoded).body as Record<string, any>;

    expect(body.choices[0].message.content).toBeNull();
    expect(body.choices[0].message.refusal).toMatch(/Usage Policy/);
    expect(body.choices[0].finish_reason).toBe('stop');
  });

  it('serves a Gemini safety block to an Anthropic client as a refusal', () => {
    const decoded = anthropicDialect.decodeRequest(adapters.anthropic.request('simple'));
    const ir = geminiDialect.decodeResponse(adapters.gemini.response('refusal'), decoded);
    const body = anthropicDialect.encodeResponse(ir, decoded).body as Record<string, any>;

    // content_filter and refusal are one stop reason on this wire.
    expect(body.stop_reason).toBe('refusal');
    expect(body.content).toEqual([]);
  });

  it('supplies the max_tokens Anthropic needs when a Gemini request had none', () => {
    const decoded = geminiDialect.decodeRequest({
      method: 'POST',
      path: '/v1beta/models/claude-haiku-5-5:generateContent',
      body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    });
    const { wire, warnings } = anthropicDialect.encodeRequest(decoded);

    expect((wire.body as Record<string, unknown>).max_tokens).toBe(8192);
    expect(warnings.map((w) => w.param)).toEqual(['max_output_tokens']);
  });
});
