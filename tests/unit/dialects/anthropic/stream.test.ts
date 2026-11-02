import { describe, it, expect } from 'vitest';
import { anthropicDialect } from '../../../../src/dialects/index.js';
import { eventsToResponse } from '../../../../src/core/index.js';
import type {
  DecodedRequest,
  HelixEvent,
  OutputReasoning,
  OutputToolCall,
} from '../../../../src/core/index.js';
import { sseFixture, sseOf } from '../../../helpers/sse-fixture.js';

/**
 * Anthropic streaming, against a stream captured from llm-mock and hand-written
 * sequences for what the mock cannot produce (tool calls, thinking, refusals,
 * mid-stream errors).
 */

const op = (): DecodedRequest =>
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

async function collect(events: AsyncIterable<HelixEvent>): Promise<HelixEvent[]> {
  const out: HelixEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const frame = (type: string, payload: Record<string, unknown>): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;

describe('anthropic streaming — captured stream', () => {
  it('maps the named events one to one onto the IR', async () => {
    const events = await collect(
      anthropicDialect.decodeStream(sseFixture('anthropic', 'stream.sse.txt'), op()),
    );

    expect(events.map((e) => e.type)).toEqual([
      'response.start',
      'content.start',
      'content.delta',
      'content.delta',
      'content.delta',
      'content.delta',
      'content.stop',
      'response.delta',
      'response.done',
    ]);
  });

  it('assembles the same response the non-streaming path would', async () => {
    const res = await eventsToResponse(
      anthropicDialect.decodeStream(sseFixture('anthropic', 'stream.sse.txt'), op()),
      'anthropic',
    );

    expect(res.id).toMatch(/^msg_/);
    expect(res.model).toBe('claude-haiku-5-5');
    expect(res.output_text).toBe('Echo: Say hello in 3 words.');
    expect(res.finish_reason).toBe('end_turn');
    expect(res.status).toBe('completed');
    // input_tokens from message_start, output_tokens from message_delta.
    expect(res.usage).toEqual({ input_tokens: 9, output_tokens: 7, total_tokens: 16 });
  });

  it('survives being split at hostile byte offsets', async () => {
    const res = await eventsToResponse(
      anthropicDialect.decodeStream(sseFixture('anthropic', 'stream.sse.txt', 1), op()),
      'anthropic',
    );
    expect(res.output_text).toBe('Echo: Say hello in 3 words.');
  });

  it('ignores ping events', async () => {
    const stream = sseOf(
      frame('message_start', {
        message: { id: 'msg_1', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } },
      }) +
        'event: ping\ndata: {"type": "ping"}\n\n' +
        frame('message_stop', {}),
    );
    const events = await collect(anthropicDialect.decodeStream(stream, op()));
    expect(events.map((e) => e.type)).toEqual(['response.start', 'response.done']);
  });
});

describe('anthropic streaming — hand-written sequences', () => {
  const TOOL_STREAM =
    frame('message_start', {
      message: { id: 'msg_t', model: 'm', usage: { input_tokens: 20, output_tokens: 1 } },
    }) +
    frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
    frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Checking.' } }) +
    frame('content_block_stop', { index: 0 }) +
    frame('content_block_start', {
      index: 1,
      content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} },
    }) +
    frame('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '' } }) +
    frame('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":' } }) +
    frame('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: ' "Paris"}' } }) +
    frame('content_block_stop', { index: 1 }) +
    frame('message_delta', {
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 30 },
    }) +
    frame('message_stop', {});

  it('streams tool arguments as fragments and parses them when the block closes', async () => {
    const events = await collect(anthropicDialect.decodeStream(sseOf(TOOL_STREAM), op()));

    const fragments = events
      .filter((e) => e.type === 'content.delta' && e.delta.type === 'tool_arguments')
      .map((e) => (e.type === 'content.delta' && e.delta.type === 'tool_arguments' ? e.delta.partial : ''));
    expect(fragments).toEqual(['', '{"city":', ' "Paris"}']);

    const res = await eventsToResponse(
      anthropicDialect.decodeStream(sseOf(TOOL_STREAM), op()),
      'anthropic',
    );
    const call = res.output[0]?.content[1] as OutputToolCall;
    expect(call.type).toBe('tool_call');
    expect(call.id).toBe('toolu_1');
    expect(call.arguments).toEqual({ city: 'Paris' });
    expect(res.finish_reason).toBe('tool_use');
    expect(res.output_text).toBe('Checking.');
    expect(res.usage).toEqual({ input_tokens: 20, output_tokens: 30, total_tokens: 50 });
  });

  it('stitches a signature_delta onto the assembled reasoning part', async () => {
    const stream =
      frame('message_start', { message: { id: 'msg_s', model: 'm', usage: { input_tokens: 1 } } }) +
      frame('content_block_start', {
        index: 0,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      }) +
      frame('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Let me ' } }) +
      frame('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'think.' } }) +
      frame('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig_abc' } }) +
      frame('content_block_stop', { index: 0 }) +
      frame('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }) +
      frame('content_block_delta', { index: 1, delta: { type: 'text_delta', text: '42' } }) +
      frame('content_block_stop', { index: 1 }) +
      frame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } }) +
      frame('message_stop', {});

    const events = await collect(anthropicDialect.decodeStream(sseOf(stream), op()));
    expect(
      events.filter((e) => e.type === 'content.delta' && e.delta.type === 'reasoning'),
    ).toHaveLength(2);

    const done = events[events.length - 1];
    if (done?.type !== 'response.done') throw new Error('expected response.done');
    const reasoning = done.response.output[0]?.content[0] as OutputReasoning;
    expect(reasoning).toEqual({ type: 'reasoning', text: 'Let me think.', signature: 'sig_abc' });
    expect(done.response.output_text).toBe('42');
  });

  it('synthesises a refusal part from stop_details on message_delta', async () => {
    const stream =
      frame('message_start', { message: { id: 'msg_r', model: 'm', usage: { input_tokens: 5 } } }) +
      frame('message_delta', {
        delta: {
          stop_reason: 'refusal',
          stop_details: { type: 'refusal', category: 'cyber', explanation: 'Declined.' },
        },
        usage: { output_tokens: 2 },
      }) +
      frame('message_stop', {});

    const res = await eventsToResponse(
      anthropicDialect.decodeStream(sseOf(stream), op()),
      'anthropic',
    );
    expect(res.finish_reason).toBe('refusal');
    expect(res.output[0]?.content).toEqual([{ type: 'refusal', refusal: 'Declined.' }]);
  });

  it('marks a paused turn incomplete', async () => {
    const stream =
      frame('message_start', { message: { id: 'msg_p', model: 'm', usage: { input_tokens: 5 } } }) +
      frame('message_delta', { delta: { stop_reason: 'pause_turn' }, usage: { output_tokens: 2 } }) +
      frame('message_stop', {});

    const res = await eventsToResponse(
      anthropicDialect.decodeStream(sseOf(stream), op()),
      'anthropic',
    );
    expect(res.status).toBe('incomplete');
  });

  it('skips server tool blocks it cannot carry, without losing the rest', async () => {
    const stream =
      frame('message_start', { message: { id: 'msg_w', model: 'm', usage: { input_tokens: 5 } } }) +
      frame('content_block_start', {
        index: 0,
        content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} },
      }) +
      frame('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"x"}' } }) +
      frame('content_block_stop', { index: 0 }) +
      frame('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }) +
      frame('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Found it.' } }) +
      frame('content_block_stop', { index: 1 }) +
      frame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } }) +
      frame('message_stop', {});

    const res = await eventsToResponse(
      anthropicDialect.decodeStream(sseOf(stream), op()),
      'anthropic',
    );
    expect(res.output[0]?.content).toEqual([{ type: 'output_text', text: 'Found it.' }]);
  });

  it('turns an in-band error into a terminal error event', async () => {
    const stream =
      frame('message_start', { message: { id: 'msg_e', model: 'm', usage: { input_tokens: 5 } } }) +
      frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
      frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'half' } }) +
      frame('error', { error: { type: 'overloaded_error', message: 'Overloaded' } });

    const events = await collect(anthropicDialect.decodeStream(sseOf(stream), op()));
    const last = events[events.length - 1];
    expect(last?.type).toBe('error');
    if (last?.type === 'error') {
      expect(last.error.category).toBe('server_error');
      expect(last.error.httpStatus).toBe(529);
      expect(last.error.message).toBe('Overloaded');
    }
    expect(events.some((e) => e.type === 'response.done')).toBe(false);
  });

  it('hands over what it has when the stream ends without message_stop', async () => {
    const stream =
      frame('message_start', { message: { id: 'msg_c', model: 'm', usage: { input_tokens: 5 } } }) +
      frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
      frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'cut' } });

    const events = await collect(anthropicDialect.decodeStream(sseOf(stream), op()));
    const last = events[events.length - 1];
    expect(last?.type).toBe('response.done');
    if (last?.type === 'response.done') {
      expect(last.response.output_text).toBe('cut');
      expect(last.response.status).toBe('in_progress');
    }
  });
});
