import { describe, it, expect } from 'vitest';
import {
  ResponseAccumulator,
  eventsToResponse,
  HelixError,
} from '../../../src/core/index.js';
import type { HelixEvent, OutputToolCall } from '../../../src/core/index.js';

/**
 * Events → response.
 *
 * Written against what the mock tier observed on live traffic: all three providers
 * concatenate, so this only ever appends. If a provider ever sent snapshots, these
 * tests would be the first thing to change.
 */

const start = (id = 'resp_1'): HelixEvent => ({
  type: 'response.start',
  id,
  model: 'gpt-4o-mini',
  created_at: 1754300000,
});

const textDelta = (text: string, content_index = 0): HelixEvent => ({
  type: 'content.delta',
  output_index: 0,
  content_index,
  delta: { type: 'text', text },
});

describe('ResponseAccumulator — text', () => {
  it('concatenates fragments in arrival order', () => {
    const acc = new ResponseAccumulator('openai');
    acc.push(start());
    acc.push({
      type: 'content.start',
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '' },
    });
    for (const piece of ['Hello', ', ', 'world']) acc.push(textDelta(piece));
    acc.push({ type: 'content.stop', output_index: 0, content_index: 0 });
    acc.push({ type: 'response.delta', finish_reason: 'end_turn' });
    acc.push({ type: 'response.done', response: acc.build() });

    const res = acc.build();
    expect(res.output_text).toBe('Hello, world');
    expect(res.id).toBe('resp_1');
    expect(res.model).toBe('gpt-4o-mini');
    expect(res.finish_reason).toBe('end_turn');
    expect(res.status).toBe('completed');
  });

  it('can be read mid-stream', () => {
    // A consumer rendering progressively asks for a snapshot after any event.
    const acc = new ResponseAccumulator('openai');
    acc.push(start());
    acc.push(textDelta('Half'));

    const partial = acc.build();
    expect(partial.output_text).toBe('Half');
    expect(partial.status).toBe('in_progress');
    expect(partial.output[0]?.status).toBe('in_progress');
  });

  it('tolerates a delta with no preceding content.start', () => {
    // OpenAI's chat stream has no block-start concept, so a dialect synthesising
    // boundaries can legitimately produce this ordering.
    const acc = new ResponseAccumulator('openai');
    acc.push(start());
    acc.push(textDelta('orphan'));

    expect(acc.build().output_text).toBe('orphan');
  });
});

describe('ResponseAccumulator — tool arguments', () => {
  const streamToolCall = (fragments: string[]): ResponseAccumulator => {
    const acc = new ResponseAccumulator('openai');
    acc.push(start());
    acc.push({
      type: 'content.start',
      output_index: 0,
      content_index: 0,
      part: {
        type: 'tool_call',
        id: 'call_1',
        name: 'get_weather',
        arguments: {},
      },
    });
    for (const partial of fragments) {
      acc.push({
        type: 'content.delta',
        output_index: 0,
        content_index: 0,
        delta: { type: 'tool_arguments', partial },
      });
    }
    return acc;
  };

  it('buffers fragments and parses only when the block closes', () => {
    // Each fragment is a piece of an incomplete JSON string; parsing early would
    // fail on all but the last.
    const acc = streamToolCall(['{"city"', ':"Par', 'is"}']);
    acc.push({ type: 'content.stop', output_index: 0, content_index: 0 });
    acc.push({ type: 'response.done', response: acc.build() });

    const call = acc.build().output[0]?.content[0] as OutputToolCall;
    expect(call.type).toBe('tool_call');
    expect(call.arguments).toEqual({ city: 'Paris' });
    // Kept verbatim, so re-encoding to OpenAI is byte-exact.
    expect(call.raw_arguments).toBe('{"city":"Paris"}');
    expect(call.id).toBe('call_1');
    expect(call.name).toBe('get_weather');
  });

  it('yields empty arguments for a truncated buffer, without throwing', () => {
    // Mid-stream the buffer is incomplete JSON. A failed parse is expected here,
    // not exceptional.
    const acc = streamToolCall(['{"city"']);
    const call = acc.build().output[0]?.content[0] as OutputToolCall;

    expect(call.arguments).toEqual({});
    expect(call.raw_arguments).toBe('{"city"');
  });

  it('does not consume the buffer when previewed mid-stream', () => {
    // A snapshot must not mutate, or the next delta would append to a cleared
    // buffer and the arguments would come out truncated.
    const acc = streamToolCall(['{"a"', ':1']);
    acc.build();
    acc.push({
      type: 'content.delta',
      output_index: 0,
      content_index: 0,
      delta: { type: 'tool_arguments', partial: '}' },
    });
    acc.push({ type: 'content.stop', output_index: 0, content_index: 0 });

    const call = acc.build().output[0]?.content[0] as OutputToolCall;
    expect(call.arguments).toEqual({ a: 1 });
  });
});

describe('ResponseAccumulator — structure', () => {
  it('keeps parts in index order, not arrival order', () => {
    const acc = new ResponseAccumulator('gemini');
    acc.push(start());
    acc.push(textDelta('second', 1));
    acc.push(textDelta('first', 0));

    expect(acc.build().output_text).toBe('firstsecond');
  });

  it('separates messages when n > 1', () => {
    const acc = new ResponseAccumulator('openai');
    acc.push(start());
    acc.push(textDelta('a', 0));
    acc.push({
      type: 'content.delta',
      output_index: 1,
      content_index: 0,
      delta: { type: 'text', text: 'b' },
    });

    const res = acc.build();
    expect(res.output).toHaveLength(2);
    expect(res.output[0]?.id).not.toBe(res.output[1]?.id);
  });

  it('keeps reasoning out of output_text', () => {
    const acc = new ResponseAccumulator('gemini');
    acc.push(start());
    acc.push({
      type: 'content.delta',
      output_index: 0,
      content_index: 0,
      delta: { type: 'reasoning', text: 'Thinking…' },
    });
    acc.push(textDelta('Answer.', 1));

    const res = acc.build();
    expect(res.output_text).toBe('Answer.');
    expect(res.output[0]?.content[0]).toMatchObject({ type: 'reasoning' });
  });
});

describe('ResponseAccumulator — terminal state', () => {
  it('reports incomplete when generation was cut short', () => {
    const acc = new ResponseAccumulator('openai');
    acc.push(start());
    acc.push(textDelta('The sea has'));
    acc.push({
      type: 'response.delta',
      finish_reason: 'max_tokens',
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    });
    acc.push({ type: 'response.done', response: acc.build() });

    const res = acc.build();
    expect(res.status).toBe('incomplete');
    expect(res.usage.total_tokens).toBe(15);
  });

  it('records a mid-stream failure as a failed response, not a throw', () => {
    // The consumer may already have rendered half an answer; an event lets it
    // decide what to do with what it has.
    const acc = new ResponseAccumulator('openai');
    acc.push(start());
    acc.push(textDelta('Partial'));
    acc.push({
      type: 'error',
      error: new HelixError({
        category: 'server_error',
        message: 'upstream died',
        provider: 'openai',
      }),
    });

    const res = acc.build();
    expect(res.status).toBe('failed');
    expect(res.output_text).toBe('Partial');
    expect(res.error).toBeTruthy();
    expect(acc.done).toBe(true);
  });
});

describe('eventsToResponse()', () => {
  async function* stream(...events: HelixEvent[]): AsyncIterable<HelixEvent> {
    for (const event of events) yield event;
  }

  it('drains a stream into one response', async () => {
    const res = await eventsToResponse(
      stream(start(), textDelta('drained'), {
        type: 'response.delta',
        finish_reason: 'end_turn',
      }),
      'openai',
    );
    expect(res.output_text).toBe('drained');
  });

  it('prefers the response carried by response.done', async () => {
    // The dialect may know things the events did not carry — the raw payload,
    // provider-specific ids — so its assembled response wins.
    const authoritative = {
      ...new ResponseAccumulator('openai').build(),
      id: 'from-dialect',
      output_text: 'authoritative',
    };

    const res = await eventsToResponse(
      stream(start(), textDelta('ignored'), {
        type: 'response.done',
        response: authoritative,
      }),
      'openai',
    );
    expect(res.id).toBe('from-dialect');
    expect(res.output_text).toBe('authoritative');
  });
});
