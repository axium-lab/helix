import { describe, it, expect } from 'vitest';
import { geminiDialect } from '../../../../src/dialects/index.js';
import { eventsToResponse } from '../../../../src/core/index.js';
import type {
  DecodedRequest,
  HelixEvent,
  OutputToolCall,
} from '../../../../src/core/index.js';
import { sseFixture, sseOf } from '../../../helpers/sse-fixture.js';

/**
 * Interactions streaming, against traffic captured from llm-mock.
 *
 * `tests/fixtures/gemini/interactions-stream.sse.txt` is a real capture, which is
 * what confirmed the event sequence: `interaction.created`, then
 * `step.start`/`step.delta`/`step.stop`, then `interaction.completed`.
 */

const op = (): DecodedRequest =>
  geminiDialect.decodeRequest({
    method: 'POST',
    path: '/v1beta/interactions',
    body: {
      model: 'gemini-3.6-flash',
      input: 'Say hello in three words.',
      stream: true,
    },
  });

async function collect(
  events: AsyncIterable<HelixEvent>,
): Promise<HelixEvent[]> {
  const out: HelixEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const stream = (text: string): AsyncIterable<HelixEvent> =>
  geminiDialect.decodeStream(sseOf(text), op());

describe('interactions streaming — text', () => {
  it('reads the captured stream end to end', async () => {
    const res = await eventsToResponse(
      geminiDialect.decodeStream(
        sseFixture('gemini', 'interactions-stream.sse.txt'),
        op(),
      ),
      'gemini',
    );

    expect(res.output_text).toBe('Echo: Say hello in three words.');
    expect(res.finish_reason).toBe('end_turn');
    expect(res.status).toBe('completed');
  });

  it('takes the id and the timestamp from interaction.created', async () => {
    // Neither is available on the generateContent stream, which sends no
    // timestamp at all.
    const events = await collect(
      geminiDialect.decodeStream(
        sseFixture('gemini', 'interactions-stream.sse.txt'),
        op(),
      ),
    );
    const start = events.find((e) => e.type === 'response.start');

    expect(start).toMatchObject({
      id: expect.stringMatching(/^v1_/),
      model: 'gemini-3.6-flash',
    });
    expect(start && 'created_at' in start && start.created_at).toBeTypeOf('number');
  });

  it('opens exactly one block for a multi-delta answer', async () => {
    const events = await collect(
      geminiDialect.decodeStream(
        sseFixture('gemini', 'interactions-stream.sse.txt'),
        op(),
      ),
    );

    expect(events.filter((e) => e.type === 'content.start')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'content.stop')).toHaveLength(1);
    expect(
      events.filter((e) => e.type === 'content.delta').length,
    ).toBeGreaterThan(1);
  });

  it('emits the events in lifecycle order', async () => {
    const events = await collect(
      geminiDialect.decodeStream(
        sseFixture('gemini', 'interactions-stream.sse.txt'),
        op(),
      ),
    );

    // The delta count follows however the server chose to fragment the text, so
    // the shape is asserted rather than the arithmetic.
    const types = events.map((e) => e.type);
    const deltas = types.filter((t) => t === 'content.delta').length;

    expect(deltas).toBeGreaterThan(1);
    expect(types).toEqual([
      'response.start',
      'content.start',
      ...Array.from({ length: deltas }, () => 'content.delta'),
      'content.stop',
      'response.delta',
      'response.done',
    ]);
  });
});

describe('interactions streaming — tool calls arrive fragmented', () => {
  const TOOL_STREAM = [
    'data: {"event_type":"interaction.created","interaction":{"id":"v1_x","status":"in_progress","model":"gemini-3.6-flash"}}',
    '',
    'data: {"event_type":"step.start","index":0,"step":{"type":"function_call","id":"call_1","name":"get_weather","arguments":{}}}',
    '',
    'data: {"event_type":"step.delta","index":0,"delta":{"type":"arguments_delta","arguments":"{\\"city\\":"}}',
    '',
    'data: {"event_type":"step.delta","index":0,"delta":{"type":"arguments_delta","arguments":"\\"Paris\\"}"}}',
    '',
    'data: {"event_type":"step.stop","index":0}',
    '',
    'data: {"event_type":"interaction.completed","interaction":{"id":"v1_x","status":"requires_action","model":"gemini-3.6-flash","usage":{"total_input_tokens":10,"total_output_tokens":5,"total_tokens":15}}}',
    '',
    '',
  ].join('\n');

  it('reassembles argument fragments into one object', async () => {
    // The reverse of generateContent, which sends `args` whole in a single frame.
    // Each `arguments_delta` here is not valid JSON on its own.
    const res = await eventsToResponse(stream(TOOL_STREAM), 'gemini');
    const call = res.output[0]?.content.find(
      (p): p is OutputToolCall => p.type === 'tool_call',
    );

    expect(call?.name).toBe('get_weather');
    expect(call?.arguments).toEqual({ city: 'Paris' });
    // The real id, present from step.start — nothing synthesised.
    expect(call?.id).toBe('call_1');
  });

  it('derives tool_use from the call, not from the status', async () => {
    const res = await eventsToResponse(stream(TOOL_STREAM), 'gemini');
    expect(res.finish_reason).toBe('tool_use');
  });

  it('carries usage from the terminal event', async () => {
    const res = await eventsToResponse(stream(TOOL_STREAM), 'gemini');
    expect(res.usage).toMatchObject({
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
    });
  });
});

describe('interactions streaming — edge cases', () => {
  it('maps a thought_summary delta onto the reasoning block', async () => {
    const events = await collect(
      stream(
        [
          'data: {"event_type":"step.start","index":0,"step":{"type":"thought"}}',
          '',
          'data: {"event_type":"step.delta","index":0,"delta":{"type":"thought_summary","content":{"type":"text","text":"Thinking."}}}',
          '',
          'data: {"event_type":"step.stop","index":0}',
          '',
          '',
        ].join('\n'),
      ),
    );

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'content.start',
          part: { type: 'reasoning' },
        }),
        expect.objectContaining({
          type: 'content.delta',
          delta: { type: 'reasoning', text: 'Thinking.' },
        }),
      ]),
    );
  });

  it('ignores a step it has no block for, without misindexing the next one', async () => {
    // A `function_result` step is an echo, not output. Its index must not consume
    // an IR content index.
    const events = await collect(
      stream(
        [
          'data: {"event_type":"step.start","index":0,"step":{"type":"function_result","call_id":"c1","result":{}}}',
          '',
          'data: {"event_type":"step.start","index":1,"step":{"type":"model_output","content":[]}}',
          '',
          'data: {"event_type":"step.delta","index":1,"delta":{"type":"text","text":"Done."}}',
          '',
          'data: {"event_type":"step.stop","index":1}',
          '',
          '',
        ].join('\n'),
      ),
    );

    const starts = events.filter((e) => e.type === 'content.start');
    expect(starts).toHaveLength(1);
    // Index 0, not 1: the skipped step did not claim a slot.
    expect(starts[0]).toMatchObject({ content_index: 0 });
  });

  it('surfaces an error event as a HelixError with the slug mapped', async () => {
    // `code` is a string here (`not_found`), unlike the integer in the HTTP body.
    const events = await collect(
      stream(
        'data: {"event_type":"error","error":{"code":"not_found","message":"Result not found."}}\n\n',
      ),
    );
    const error = events.find((e) => e.type === 'error');

    expect(error).toBeDefined();
    expect(error && 'error' in error && error.error.category).toBe('not_found');
    expect(error && 'error' in error && error.error.message).toBe(
      'Result not found.',
    );
  });

  it('closes an open block when the connection drops mid-stream', async () => {
    const events = await collect(
      stream(
        [
          'data: {"event_type":"step.start","index":0,"step":{"type":"model_output","content":[]}}',
          '',
          'data: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"cut off"}}',
          '',
          '',
        ].join('\n'),
      ),
    );

    expect(events.filter((e) => e.type === 'content.stop')).toHaveLength(1);
    expect(events[events.length - 1]?.type).toBe('response.done');
  });

  it('survives being chunked at arbitrary byte offsets', async () => {
    // Frame boundaries have nothing to do with packet boundaries.
    for (const size of [1, 7, 512]) {
      const res = await eventsToResponse(
        geminiDialect.decodeStream(
          sseFixture('gemini', 'interactions-stream.sse.txt', size),
          op(),
        ),
        'gemini',
      );
      expect(res.output_text).toBe('Echo: Say hello in three words.');
    }
  });
});

describe('interactions streaming — encode', () => {
  async function encoded(text: string): Promise<Record<string, unknown>[]> {
    const bytes: Uint8Array[] = [];
    for await (const chunk of geminiDialect.encodeStream(stream(text), op())) {
      bytes.push(chunk);
    }

    return new TextDecoder()
      .decode(new Uint8Array(bytes.flatMap((b) => [...b])))
      .split('\n\n')
      .filter((frame) => frame.startsWith('data: '))
      .map((frame) => JSON.parse(frame.slice('data: '.length)));
  }

  it('re-emits the named lifecycle events', async () => {
    const frames = await encoded(
      [
        'data: {"event_type":"interaction.created","interaction":{"id":"v1_x","status":"in_progress","model":"gemini-3.6-flash","created":"2026-08-10T09:00:00Z"}}',
        '',
        'data: {"event_type":"step.start","index":0,"step":{"type":"model_output","content":[]}}',
        '',
        'data: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"Hi"}}',
        '',
        'data: {"event_type":"step.stop","index":0}',
        '',
        'data: {"event_type":"interaction.completed","interaction":{"id":"v1_x","status":"completed","model":"gemini-3.6-flash"}}',
        '',
        '',
      ].join('\n'),
    );

    expect(frames.map((f) => f.event_type)).toEqual([
      'interaction.created',
      'step.start',
      'step.delta',
      'step.stop',
      'interaction.completed',
    ]);
  });

  it('passes argument fragments straight through, without buffering', async () => {
    // The whole difference from stream.encode.ts, which must hold them back
    // because generateContent needs a complete args object.
    const frames = await encoded(
      [
        'data: {"event_type":"step.start","index":0,"step":{"type":"function_call","id":"c1","name":"f","arguments":{}}}',
        '',
        'data: {"event_type":"step.delta","index":0,"delta":{"type":"arguments_delta","arguments":"{\\"a\\":"}}',
        '',
        'data: {"event_type":"step.delta","index":0,"delta":{"type":"arguments_delta","arguments":"1}"}}',
        '',
        'data: {"event_type":"step.stop","index":0}',
        '',
        '',
      ].join('\n'),
    );

    const deltas = frames.filter((f) => f.event_type === 'step.delta');
    expect(deltas).toHaveLength(2);
    expect(deltas.map((d) => (d.delta as Record<string, unknown>).arguments)).toEqual(
      ['{"a":', '1}'],
    );
  });

  it('rebuilds a usable interaction on the terminal event', async () => {
    const frames = await encoded(
      [
        'data: {"event_type":"interaction.created","interaction":{"id":"v1_x","status":"in_progress","model":"gemini-3.6-flash"}}',
        '',
        'data: {"event_type":"step.start","index":0,"step":{"type":"model_output","content":[]}}',
        '',
        'data: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"Hello"}}',
        '',
        'data: {"event_type":"step.stop","index":0}',
        '',
        'data: {"event_type":"interaction.completed","interaction":{"id":"v1_x","status":"completed","model":"gemini-3.6-flash","usage":{"total_input_tokens":3,"total_output_tokens":1,"total_tokens":4}}}',
        '',
        '',
      ].join('\n'),
    );

    const last = frames[frames.length - 1];
    expect(last?.interaction).toMatchObject({
      id: 'v1_x',
      object: 'interaction',
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Hello' }] }],
      usage: { total_input_tokens: 3, total_tokens: 4 },
    });
  });
});
