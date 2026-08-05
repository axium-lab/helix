import { describe, it, expect } from 'vitest';
import { parseSse } from '../../../src/transports/sse.js';
import type { SseFrame } from '../../../src/transports/sse.js';

/** Feeds text as a byte stream, split exactly where the test wants it split. */
async function* bytes(...parts: string[]): AsyncIterable<Uint8Array> {
  const encoder = new TextEncoder();
  for (const part of parts) yield encoder.encode(part);
}

async function collect(...parts: string[]): Promise<SseFrame[]> {
  const frames: SseFrame[] = [];
  for await (const frame of parseSse(bytes(...parts))) frames.push(frame);
  return frames;
}

describe('parseSse — basics', () => {
  it('parses consecutive data frames', async () => {
    const frames = await collect('data: one\n\ndata: two\n\n');
    expect(frames).toEqual([{ data: 'one' }, { data: 'two' }]);
  });

  it('keeps named events, which Anthropic needs', async () => {
    // OpenAI and Gemini only send `data:`, so `event` cannot be a required field —
    // but Anthropic names every frame.
    const frames = await collect(
      'event: message_start\ndata: {"type":"message_start"}\n\n',
    );
    expect(frames[0]).toEqual({
      event: 'message_start',
      data: '{"type":"message_start"}',
    });
  });

  it('joins multi-line data with newlines', async () => {
    // The spec allows it and providers use it for text containing line breaks.
    const frames = await collect('data: line one\ndata: line two\n\n');
    expect(frames[0]?.data).toBe('line one\nline two');
  });

  it('strips exactly one space after the colon, no more', async () => {
    const frames = await collect('data:  two spaces\n\n');
    expect(frames[0]?.data).toBe(' two spaces');
  });

  it('accepts CRLF line endings', async () => {
    // A provider behind a proxy that normalises line endings can produce either.
    const frames = await collect('data: one\r\n\r\ndata: two\r\n\r\n');
    expect(frames).toEqual([{ data: 'one' }, { data: 'two' }]);
  });

  it('ignores comment lines used as keep-alives', async () => {
    const frames = await collect(': ping\n\ndata: real\n\n');
    expect(frames).toEqual([{ data: 'real' }]);
  });

  it('parses id and retry', async () => {
    const frames = await collect('id: 42\nretry: 3000\ndata: x\n\n');
    expect(frames[0]).toEqual({ id: '42', retry: 3000, data: 'x' });
  });

  it('ignores unknown fields', async () => {
    const frames = await collect('foo: bar\ndata: x\n\n');
    expect(frames[0]).toEqual({ data: 'x' });
  });
});

describe('parseSse — chunk boundaries', () => {
  it('reassembles a frame split mid-line', async () => {
    // Network chunks have nothing to do with frame boundaries.
    const frames = await collect('data: hel', 'lo world\n', '\n');
    expect(frames).toEqual([{ data: 'hello world' }]);
  });

  it('handles a boundary split between the two newlines', async () => {
    const frames = await collect('data: one\n', '\ndata: two\n\n');
    expect(frames).toEqual([{ data: 'one' }, { data: 'two' }]);
  });

  it('handles several frames arriving in one chunk', async () => {
    const frames = await collect('data: a\n\ndata: b\n\ndata: c\n\n');
    expect(frames.map((f) => f.data)).toEqual(['a', 'b', 'c']);
  });

  it('emits a trailing frame when the stream ends without a blank line', async () => {
    // Providers do this when the connection closes right after the last event.
    const frames = await collect('data: last');
    expect(frames).toEqual([{ data: 'last' }]);
  });

  it('does not emit anything for a stream that ends cleanly', async () => {
    const frames = await collect('data: a\n\n');
    expect(frames).toHaveLength(1);
  });

  it('survives a UTF-8 character split across chunks', async () => {
    // The subtle one: decoding each chunk independently corrupts multi-byte
    // characters at random boundaries, so it only breaks under load. "café" —
    // the é is two bytes, split here between chunks.
    const encoded = new TextEncoder().encode('data: café\n\n');
    const split = 9; // lands inside the é
    const frames: SseFrame[] = [];
    for await (const frame of parseSse(
      (async function* () {
        yield encoded.slice(0, split);
        yield encoded.slice(split);
      })(),
    )) {
      frames.push(frame);
    }
    expect(frames).toEqual([{ data: 'café' }]);
  });

  it('survives an emoji split across chunks', async () => {
    const encoded = new TextEncoder().encode('data: 🚀 go\n\n');
    const frames: SseFrame[] = [];
    for await (const frame of parseSse(
      (async function* () {
        yield encoded.slice(0, 8); // inside the 4-byte emoji
        yield encoded.slice(8);
      })(),
    )) {
      frames.push(frame);
    }
    expect(frames[0]?.data).toBe('🚀 go');
  });
});

describe('parseSse — meaning is left to the dialect', () => {
  it('yields [DONE] as an ordinary frame', async () => {
    // `data: [DONE]` is an OpenAI convention, not part of SSE. Interpreting it
    // here would put dialect semantics in the transport layer.
    const frames = await collect('data: {"x":1}\n\ndata: [DONE]\n\n');
    expect(frames).toEqual([{ data: '{"x":1}' }, { data: '[DONE]' }]);
  });

  it('does not parse the JSON payload', async () => {
    const frames = await collect('data: {"not":"parsed"}\n\n');
    expect(frames[0]?.data).toBeTypeOf('string');
  });

  it('yields nothing for an empty stream', async () => {
    expect(await collect()).toEqual([]);
    expect(await collect('')).toEqual([]);
    expect(await collect('\n\n')).toEqual([]);
  });
});
