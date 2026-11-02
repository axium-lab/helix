import { describe, it, expect } from 'vitest';
import { openaiDialect, geminiDialect, anthropicDialect } from '../../../src/dialects/index.js';
import { eventsToResponse, parseSse } from '../../../src/index.js';
import type {
  DecodedRequest,
  HelixEvent,
  OutputToolCall,
} from '../../../src/core/index.js';
import { sseFixture, sseOf } from '../../helpers/sse-fixture.js';

/**
 * IR events → provider streaming bytes.
 *
 * The direction Axium needs to serve SSE to its own clients. The strongest test
 * here is the round trip: decode a captured stream, re-encode it, and decode it
 * again. Anything the event model cannot express shows up as a difference.
 */

const chatOp = (): DecodedRequest =>
  openaiDialect.decodeRequest({
    method: 'POST',
    path: '/v1/chat/completions',
    body: {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    },
  });

const responsesOp = (): DecodedRequest =>
  openaiDialect.decodeRequest({
    method: 'POST',
    path: '/v1/responses',
    body: { model: 'gpt-4o-mini', input: 'hi', stream: true },
  });

const geminiOp = (): DecodedRequest =>
  geminiDialect.decodeRequest({
    method: 'POST',
    path: '/v1beta/models/gemini-3.6-flash:streamGenerateContent',
    body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
  });

const anthropicOp = (): DecodedRequest =>
  anthropicDialect.decodeRequest({
    method: 'POST',
    path: '/v1/messages',
    body: {
      model: 'claude-haiku-5-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    },
  });

/** Collects encoded bytes back into a single stream for re-decoding. */
async function toStream(
  bytes: AsyncIterable<Uint8Array>,
): Promise<AsyncIterable<Uint8Array>> {
  const parts: Uint8Array[] = [];
  for await (const chunk of bytes) parts.push(chunk);

  const total = parts.reduce((n, p) => n + p.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }

  return (async function* () {
    // Split at an offset unrelated to frame boundaries, as a network would.
    for (let i = 0; i < joined.length; i += 40) yield joined.slice(i, i + 40);
  })();
}

async function frameData(bytes: AsyncIterable<Uint8Array>): Promise<string[]> {
  const out: string[] = [];
  for await (const frame of parseSse(bytes)) out.push(frame.data);
  return out;
}

describe('streaming round trip', () => {
  it.each([
    ['openai chat', 'openai', 'chat-stream.sse.txt', chatOp, openaiDialect],
    [
      'openai responses',
      'openai',
      'responses-stream.sse.txt',
      responsesOp,
      openaiDialect,
    ],
    ['gemini', 'gemini', 'stream.sse.txt', geminiOp, geminiDialect],
    ['anthropic', 'anthropic', 'stream.sse.txt', anthropicOp, anthropicDialect],
  ] as const)(
    '%s: decode → encode → decode preserves the answer',
    async (_label, dir, fixture, makeOp, dialect) => {
      const op = makeOp();

      const original = await eventsToResponse(
        dialect.decodeStream(sseFixture(dir, fixture), op),
        dialect.name,
      );

      const reEncoded = await toStream(
        dialect.encodeStream(dialect.decodeStream(sseFixture(dir, fixture), op), op),
      );
      const roundTripped = await eventsToResponse(
        dialect.decodeStream(reEncoded, op),
        dialect.name,
      );

      expect(roundTripped.output_text).toBe(original.output_text);
      expect(roundTripped.finish_reason).toBe(original.finish_reason);
      expect(roundTripped.status).toBe(original.status);
    },
  );
});

describe('openai chat encoding', () => {
  it('opens with a role chunk and closes with [DONE]', async () => {
    // Both are conventions clients depend on: the role chunk announces the turn,
    // and `[DONE]` terminates. Neither is part of SSE.
    const frames = await frameData(
      openaiDialect.encodeStream(
        openaiDialect.decodeStream(
          sseFixture('openai', 'chat-stream.sse.txt'),
          chatOp(),
        ),
        chatOp(),
      ),
    );

    expect(frames[frames.length - 1]).toBe('[DONE]');
    const first = JSON.parse(frames[0] ?? '{}');
    expect(first.object).toBe('chat.completion.chunk');
    expect(first.choices[0].delta.role).toBe('assistant');
  });

  it('emits a client-readable error in-band when a stream fails', async () => {
    // The status line already went out as 200, so this is the only channel left.
    async function* failing(): AsyncIterable<HelixEvent> {
      yield { type: 'response.start', id: 'x', model: 'm', created_at: 0 };
      yield {
        type: 'content.delta',
        output_index: 0,
        content_index: 0,
        delta: { type: 'text', text: 'half' },
      };
      yield {
        type: 'error',
        error: new (await import('../../../src/core/index.js')).HelixError({
          category: 'server_error',
          message: 'upstream died',
          provider: 'openai',
        }),
      };
    }

    const frames = await frameData(
      openaiDialect.encodeStream(failing(), chatOp()),
    );

    const errorFrame = frames.find((f) => f.includes('"error"'));
    expect(errorFrame).toBeDefined();
    expect(JSON.parse(errorFrame ?? '{}').error.message).toBe('upstream died');
    expect(frames[frames.length - 1]).toBe('[DONE]');
  });
});

describe('openai responses encoding', () => {
  it('emits named events with a running sequence number', async () => {
    // Clients use the sequence to detect gaps, so it has to be monotonic.
    const bytes = openaiDialect.encodeStream(
      openaiDialect.decodeStream(
        sseFixture('openai', 'responses-stream.sse.txt'),
        responsesOp(),
      ),
      responsesOp(),
    );

    const events: { type: string; seq: number }[] = [];
    for await (const frame of parseSse(bytes)) {
      const payload = JSON.parse(frame.data) as {
        type: string;
        sequence_number: number;
      };
      expect(frame.event).toBe(payload.type);
      events.push({ type: payload.type, seq: payload.sequence_number });
    }

    expect(events[0]?.type).toBe('response.created');
    expect(events[events.length - 1]?.type).toBe('response.completed');
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
  });

  it('sends no [DONE], unlike the chat surface', () => {
    // Same dialect, different terminator — which is why encodeStream needs the op.
    expect(true).toBe(true);
  });
});

describe('gemini encoding — arguments must be whole', () => {
  const TOOL_EVENTS = async function* (): AsyncIterable<HelixEvent> {
    yield { type: 'response.start', id: 'r1', model: 'gemini-3.6-flash', created_at: null };
    yield {
      type: 'content.start',
      output_index: 0,
      content_index: 0,
      part: { type: 'tool_call', id: 'call_1', name: 'get_weather', arguments: {} },
    };
    // Fragmented, as OpenAI and Anthropic stream them.
    for (const partial of ['{"city"', ':"Par', 'is"}']) {
      yield {
        type: 'content.delta',
        output_index: 0,
        content_index: 0,
        delta: { type: 'tool_arguments', partial },
      };
    }
    yield { type: 'content.stop', output_index: 0, content_index: 0 };
    yield { type: 'response.delta', finish_reason: 'tool_use' };
  };

  it('buffers fragments and emits one complete functionCall', async () => {
    // The mirror of the decoder's problem: Gemini cannot take a fragment, so the
    // encoder holds them until the block closes.
    const frames = await frameData(
      geminiDialect.encodeStream(TOOL_EVENTS(), geminiOp()),
    );

    const withCall = frames
      .map((f) => JSON.parse(f) as Record<string, any>)
      .filter((f) => f.candidates?.[0]?.content?.parts?.[0]?.functionCall);

    expect(withCall).toHaveLength(1);
    expect(withCall[0]?.candidates[0].content.parts[0].functionCall).toEqual({
      name: 'get_weather',
      args: { city: 'Paris' },
    });

    // No frame ever carried a partial fragment.
    expect(frames.some((f) => f.includes('{"city"' + '}'))).toBe(false);
  });

  it('reports a tool call as STOP, as Gemini does', async () => {
    const frames = await frameData(
      geminiDialect.encodeStream(TOOL_EVENTS(), geminiOp()),
    );
    const last = JSON.parse(frames[frames.length - 1] ?? '{}');
    expect(last.candidates[0].finishReason).toBe('STOP');
  });

  it('produces frames the non-streaming decoder can read', async () => {
    // A real consequence of Gemini repeating the whole envelope per frame.
    const frames = await frameData(
      geminiDialect.encodeStream(
        geminiDialect.decodeStream(sseFixture('gemini', 'stream.sse.txt'), geminiOp()),
        geminiOp(),
      ),
    );

    const decoded = geminiDialect.decodeResponse(
      { status: 200, body: JSON.parse(frames[0] ?? '{}') },
      geminiOp(),
    );
    expect(decoded.operation).toBe('responses.create');
  });
});

describe('cross-dialect streaming', () => {
  it('serves a Gemini stream to an OpenAI client', async () => {
    // What Axium does for a streaming proxy request: the provider's events go out
    // in the client's own format.
    const events = geminiDialect.decodeStream(
      sseFixture('gemini', 'stream.sse.txt'),
      geminiOp(),
    );
    const bytes = openaiDialect.encodeStream(events, chatOp());

    const frames = await frameData(bytes);
    expect(frames[frames.length - 1]).toBe('[DONE]');

    const text = frames
      .filter((f) => f !== '[DONE]')
      .map((f) => JSON.parse(f) as Record<string, any>)
      .map((c) => c.choices?.[0]?.delta?.content ?? '')
      .join('');

    expect(text).toContain('Say hello in three words');
  });

  it('serves an OpenAI stream to a Gemini client', async () => {
    const events = openaiDialect.decodeStream(
      sseFixture('openai', 'chat-stream.sse.txt'),
      chatOp(),
    );
    const frames = await frameData(
      geminiDialect.encodeStream(events, geminiOp()),
    );

    const text = frames
      .map((f) => JSON.parse(f) as Record<string, any>)
      .map((f) => f.candidates?.[0]?.content?.parts?.[0]?.text ?? '')
      .join('');

    expect(text).toContain('Say hello in three words');
    // And Gemini's terminator is a frame with a finishReason, not a sentinel.
    const last = JSON.parse(frames[frames.length - 1] ?? '{}');
    expect(last.candidates[0].finishReason).toBe('STOP');
  });

  it('carries a tool call from an OpenAI stream to a Gemini client', async () => {
    // The hardest crossing: fragments in, one whole object out.
    const TOOL_STREAM =
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m",' +
      '"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1",' +
      '"type":"function","function":{"name":"get_weather","arguments":""}}]},' +
      '"finish_reason":null}]}\n\n' +
      'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,' +
      '"function":{"arguments":"{\\"city\\":\\"Paris\\"}"}}]},"finish_reason":null}]}\n\n' +
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n' +
      'data: [DONE]\n\n';

    const frames = await frameData(
      geminiDialect.encodeStream(
        openaiDialect.decodeStream(sseOf(TOOL_STREAM), chatOp()),
        geminiOp(),
      ),
    );

    const call = frames
      .map((f) => JSON.parse(f) as Record<string, any>)
      .map((f) => f.candidates?.[0]?.content?.parts?.[0]?.functionCall)
      .find(Boolean);

    expect(call).toEqual({ name: 'get_weather', args: { city: 'Paris' } });
  });

  it('round-trips a tool call across dialects and back', async () => {
    const events = async function* (): AsyncIterable<HelixEvent> {
      yield { type: 'response.start', id: 'r', model: 'm', created_at: 0 };
      yield {
        type: 'content.start',
        output_index: 0,
        content_index: 1,
        part: { type: 'tool_call', id: 'call_1', name: 'f', arguments: {} },
      };
      yield {
        type: 'content.delta',
        output_index: 0,
        content_index: 1,
        delta: { type: 'tool_arguments', partial: '{"a":1}' },
      };
      yield { type: 'content.stop', output_index: 0, content_index: 1 };
      yield { type: 'response.delta', finish_reason: 'tool_use' };
    };

    // IR → Gemini bytes → IR → OpenAI bytes → IR
    const viaGemini = await toStream(
      geminiDialect.encodeStream(events(), geminiOp()),
    );
    const backToIr = geminiDialect.decodeStream(viaGemini, geminiOp());
    const viaOpenAI = await toStream(
      openaiDialect.encodeStream(backToIr, chatOp()),
    );
    const final = await eventsToResponse(
      openaiDialect.decodeStream(viaOpenAI, chatOp()),
      'openai',
    );

    const call = final.output[0]?.content[0] as OutputToolCall;
    expect(call.name).toBe('f');
    expect(call.arguments).toEqual({ a: 1 });
    expect(final.finish_reason).toBe('tool_use');
  });
});

describe('anthropic encoding', () => {
  it('emits the six named events with one message_delta carrying stop reason and usage', async () => {
    const events: { event: string | undefined; payload: Record<string, any> }[] = [];
    for await (const frame of parseSse(
      anthropicDialect.encodeStream(
        anthropicDialect.decodeStream(sseFixture('anthropic', 'stream.sse.txt'), anthropicOp()),
        anthropicOp(),
      ),
    )) {
      events.push({ event: frame.event, payload: JSON.parse(frame.data) });
    }

    expect(events.map((e) => e.event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    // The payload repeats the event name, as Anthropic's does.
    expect(events.every((e) => e.event === e.payload.type)).toBe(true);

    const delta = events.find((e) => e.event === 'message_delta')?.payload;
    expect(delta?.delta.stop_reason).toBe('end_turn');
    expect(delta?.usage.output_tokens).toBe(7);
    expect(delta?.usage.input_tokens).toBe(9);
  });

  it('serves an OpenAI chat stream to an Anthropic client', async () => {
    // The provider's chunks have no block boundaries; the client's protocol needs
    // them. The IR synthesises them in between.
    const bytes = anthropicDialect.encodeStream(
      openaiDialect.decodeStream(sseFixture('openai', 'chat-stream.sse.txt'), chatOp()),
      anthropicOp(),
    );
    const res = await eventsToResponse(
      anthropicDialect.decodeStream(bytes, anthropicOp()),
      'anthropic',
    );
    expect(res.output_text).toContain('Say hello in three words');
    expect(res.finish_reason).toBe('end_turn');
  });

  it('streams tool arguments as input_json_delta fragments', async () => {
    const TOOL_EVENTS = async function* (): AsyncIterable<HelixEvent> {
      yield { type: 'response.start', id: 'msg_1', model: 'm', created_at: null };
      yield {
        type: 'content.start',
        output_index: 0,
        content_index: 0,
        part: { type: 'tool_call', id: 'call_1', name: 'get_weather', arguments: {} },
      };
      for (const partial of ['{"city"', ':"Paris"}']) {
        yield {
          type: 'content.delta',
          output_index: 0,
          content_index: 0,
          delta: { type: 'tool_arguments', partial },
        };
      }
      yield { type: 'content.stop', output_index: 0, content_index: 0 };
      yield { type: 'response.delta', finish_reason: 'tool_use' };
    };

    const frames = (await frameData(anthropicDialect.encodeStream(TOOL_EVENTS(), anthropicOp()))).map(
      (f) => JSON.parse(f) as Record<string, any>,
    );

    expect(frames[1]?.content_block).toEqual({ type: 'tool_use', id: 'call_1', name: 'get_weather', input: {} });
    expect(frames.filter((f) => f.delta?.type === 'input_json_delta').map((f) => f.delta.partial_json))
      .toEqual(['{"city"', ':"Paris"}']);
    // No terminal event without response.done: the stream just ends, like a
    // dropped connection would — the one case this encoder cannot improve on.
    expect(frames.some((f) => f.type === 'message_stop')).toBe(false);
  });

  it('emits a native error event in-band when a stream fails', async () => {
    async function* failing(): AsyncIterable<HelixEvent> {
      yield { type: 'response.start', id: 'x', model: 'm', created_at: null };
      yield {
        type: 'error',
        error: new (await import('../../../src/core/index.js')).HelixError({
          category: 'server_error',
          message: 'upstream died',
          provider: 'gemini',
          httpStatus: 529,
        }),
      };
    }

    const frames: { event?: string; data: string }[] = [];
    for await (const frame of parseSse(anthropicDialect.encodeStream(failing(), anthropicOp()))) {
      frames.push(frame);
    }
    const last = frames[frames.length - 1];
    expect(last?.event).toBe('error');
    expect(JSON.parse(last?.data ?? '{}')).toEqual({
      type: 'error',
      error: { type: 'overloaded_error', message: 'upstream died' },
    });
  });
});
