import { describe, it, expect } from 'vitest';
import { openaiDialect } from '../../../../src/dialects/index.js';
import { eventsToResponse } from '../../../../src/core/index.js';
import type {
  DecodedRequest,
  HelixEvent,
  OutputToolCall,
} from '../../../../src/core/index.js';
import { sseFixture, sseOf } from '../../../helpers/sse-fixture.js';

/**
 * OpenAI streaming, against captured live traffic.
 *
 * The fixtures in `tests/fixtures/openai/*-stream.sse.txt` came off a real server,
 * and the helper replays them split at arbitrary byte offsets — because frame
 * boundaries have nothing to do with packet boundaries, and a parser that ignores
 * buffering would pass if fed the whole file at once.
 */

const chatOp = (stream = true): DecodedRequest =>
  openaiDialect.decodeRequest({
    method: 'POST',
    path: '/v1/chat/completions',
    body: {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hi' }],
      stream,
    },
  });

const responsesOp = (): DecodedRequest =>
  openaiDialect.decodeRequest({
    method: 'POST',
    path: '/v1/responses',
    body: { model: 'gpt-4o-mini', input: 'hi', stream: true },
  });

async function collect(
  events: AsyncIterable<HelixEvent>,
): Promise<HelixEvent[]> {
  const out: HelixEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe('openai chat streaming', () => {
  it('produces the event sequence from a captured stream', async () => {
    const events = await collect(
      openaiDialect.decodeStream(
        sseFixture('openai', 'chat-stream.sse.txt'),
        chatOp(),
      ),
    );

    const types = events.map((e) => e.type);
    expect(types[0]).toBe('response.start');
    expect(types[types.length - 1]).toBe('response.done');
    expect(types).toContain('content.delta');
  });

  it('synthesises block boundaries this surface does not send', async () => {
    // The chunks carry no start/stop markers at all — nothing in the wire format
    // says where a piece of content begins. They are inferred here.
    const raw = sseFixture('openai', 'chat-stream.sse.txt');
    const events = await collect(openaiDialect.decodeStream(raw, chatOp()));

    expect(events.filter((e) => e.type === 'content.start')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'content.stop')).toHaveLength(1);

    // And the start precedes every delta for that index.
    const startAt = events.findIndex((e) => e.type === 'content.start');
    const firstDeltaAt = events.findIndex((e) => e.type === 'content.delta');
    expect(startAt).toBeLessThan(firstDeltaAt);
  });

  it('assembles the same text the non-streaming path would', async () => {
    const res = await eventsToResponse(
      openaiDialect.decodeStream(
        sseFixture('openai', 'chat-stream.sse.txt'),
        chatOp(),
      ),
      'openai',
    );

    expect(res.output_text).toContain('Say hello in three words');
    expect(res.finish_reason).toBe('end_turn');
    expect(res.status).toBe('completed');
    expect(res.id).toMatch(/^chatcmpl-/);
    expect(res.model).toBe('gpt-4o-mini');
  });

  it('stops at [DONE] without treating it as data', async () => {
    // `[DONE]` is an OpenAI convention, not part of SSE, so the transport hands it
    // over as an ordinary frame and this is where it is understood.
    const events = await collect(
      openaiDialect.decodeStream(
        sseFixture('openai', 'chat-stream.sse.txt'),
        chatOp(),
      ),
    );
    expect(events.every((e) => JSON.stringify(e).includes('[DONE]') === false))
      .toBe(true);
  });

  it('survives being split at hostile byte offsets', async () => {
    // One byte at a time: every frame boundary, and every multi-byte character,
    // straddles a chunk.
    const res = await eventsToResponse(
      openaiDialect.decodeStream(
        sseFixture('openai', 'chat-stream.sse.txt', 1),
        chatOp(),
      ),
      'openai',
    );
    expect(res.output_text).toContain('Say hello in three words');
  });
});

describe('openai chat streaming — tool calls', () => {
  /** Hand-written: the mock does not emit tool calls. */
  const TOOL_STREAM = [
    'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1754300000,"model":"gpt-4o-mini","choices":[{"index":0,"delta":{"role":"assistant","content":null},"finish_reason":null}]}',
    'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_9RkT2mQ1","type":"function","function":{"name":"get_weather","arguments":""}}]},"finish_reason":null}]}',
    'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"city\\""}}]},"finish_reason":null}]}',
    'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"Paris\\"}"}}]},"finish_reason":null}]}',
    'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    'data: [DONE]',
  ].join('\n\n') + '\n\n';

  it('reassembles arguments split across chunks', async () => {
    // The streaming asymmetry: OpenAI fragments the argument JSON, so no single
    // chunk parses on its own.
    const res = await eventsToResponse(
      openaiDialect.decodeStream(sseOf(TOOL_STREAM), chatOp()),
      'openai',
    );

    const call = res.output[0]?.content[0] as OutputToolCall;
    expect(call.type).toBe('tool_call');
    expect(call.id).toBe('call_9RkT2mQ1');
    expect(call.name).toBe('get_weather');
    expect(call.arguments).toEqual({ city: 'Paris' });
    expect(call.raw_arguments).toBe('{"city":"Paris"}');
    expect(res.finish_reason).toBe('tool_use');
  });

  it('opens the block on the chunk carrying id and name', async () => {
    // Later chunks carry only fragments, so the identity has to be captured from
    // the first one or it is lost.
    const events = await collect(
      openaiDialect.decodeStream(sseOf(TOOL_STREAM), chatOp()),
    );
    const start = events.find((e) => e.type === 'content.start');

    expect(start).toBeDefined();
    if (start?.type !== 'content.start') return;
    expect(start.part).toMatchObject({
      type: 'tool_call',
      id: 'call_9RkT2mQ1',
      name: 'get_weather',
    });
    // Tool calls sit above text in one flat index space.
    expect(start.content_index).toBe(1);
  });

  it('closes blocks before reporting the finish reason', async () => {
    // Order matters: the accumulator parses buffered arguments on `content.stop`,
    // so a finish reason arriving first would leave them unparsed.
    const events = await collect(
      openaiDialect.decodeStream(sseOf(TOOL_STREAM), chatOp()),
    );
    const stopAt = events.findIndex((e) => e.type === 'content.stop');
    const finishAt = events.findIndex(
      (e) => e.type === 'response.delta' && e.finish_reason !== undefined,
    );
    expect(stopAt).toBeGreaterThanOrEqual(0);
    expect(stopAt).toBeLessThan(finishAt);
  });
});

describe('openai responses streaming', () => {
  it('maps the named events from a captured stream', async () => {
    const events = await collect(
      openaiDialect.decodeStream(
        sseFixture('openai', 'responses-stream.sse.txt'),
        responsesOp(),
      ),
    );

    const types = events.map((e) => e.type);
    expect(types[0]).toBe('response.start');
    expect(types).toContain('content.start');
    expect(types).toContain('content.delta');
    expect(types).toContain('content.stop');
    expect(types[types.length - 1]).toBe('response.done');
  });

  it('takes the terminal response from the provider, not the accumulator', async () => {
    // `response.completed` carries the finished object, so the dialect knows more
    // than its own event stream — the one place that is true.
    const events = await collect(
      openaiDialect.decodeStream(
        sseFixture('openai', 'responses-stream.sse.txt'),
        responsesOp(),
      ),
    );
    const done = events[events.length - 1];

    expect(done?.type).toBe('response.done');
    if (done?.type !== 'response.done') return;
    expect(done.response.id).toMatch(/^resp_/);
    expect(done.response.usage.total_tokens).toBeGreaterThan(0);
    // Present only because the provider sent it; the accumulator never saw a raw
    // payload for this stream.
    expect(done.response.metadata.raw).toBeTruthy();
  });

  it('assembles the same text as the chat surface', async () => {
    // Two very different event vocabularies, one IR.
    const fromResponses = await eventsToResponse(
      openaiDialect.decodeStream(
        sseFixture('openai', 'responses-stream.sse.txt'),
        responsesOp(),
      ),
      'openai',
    );
    const fromChat = await eventsToResponse(
      openaiDialect.decodeStream(
        sseFixture('openai', 'chat-stream.sse.txt'),
        chatOp(),
      ),
      'openai',
    );

    expect(fromResponses.output_text).toBe(fromChat.output_text);
    expect(fromResponses.finish_reason).toBe(fromChat.finish_reason);
  });

  it('hands over what it has if the stream is cut short', async () => {
    // A dropped connection: no terminal event ever arrives.
    const truncated = [
      'event: response.created',
      'data: {"type":"response.created","response":{"id":"resp_x","model":"gpt-4o-mini","created_at":1}}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"half an"}',
      '',
      '',
    ].join('\n');

    const res = await eventsToResponse(
      openaiDialect.decodeStream(sseOf(truncated), responsesOp()),
      'openai',
    );

    expect(res.output_text).toBe('half an');
    // Never completed, and it says so rather than claiming success.
    expect(res.status).toBe('in_progress');
  });
});
