import { describe, it, expect } from 'vitest';
import { geminiDialect, openaiDialect } from '../../../../src/dialects/index.js';
import { eventsToResponse } from '../../../../src/core/index.js';
import type {
  DecodedRequest,
  HelixEvent,
  OutputToolCall,
} from '../../../../src/core/index.js';
import { sseFixture, sseOf } from '../../../helpers/sse-fixture.js';

/**
 * Gemini streaming, against captured live traffic.
 *
 * The fixture in `tests/fixtures/gemini/stream.sse.txt` came off a real server and
 * is what disproved the earlier claim that Gemini sends snapshots needing a diff.
 */

const op = (): DecodedRequest =>
  geminiDialect.decodeRequest({
    method: 'POST',
    path: '/v1beta/models/gemini-3.6-flash:streamGenerateContent',
    body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
  });

async function collect(
  events: AsyncIterable<HelixEvent>,
): Promise<HelixEvent[]> {
  const out: HelixEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe('gemini streaming — text', () => {
  it('concatenates fragments rather than diffing snapshots', async () => {
    const res = await eventsToResponse(
      geminiDialect.decodeStream(sseFixture('gemini', 'stream.sse.txt'), op()),
      'gemini',
    );

    expect(res.output_text).toContain('Say hello in three words');
    expect(res.finish_reason).toBe('end_turn');
    expect(res.status).toBe('completed');
  });

  it('opens exactly one text block for a multi-frame answer', async () => {
    // Each frame carries a fresh one-element `parts` array, so a decoder keyed on
    // the array index would open a new block per frame and shred the text.
    const events = await collect(
      geminiDialect.decodeStream(sseFixture('gemini', 'stream.sse.txt'), op()),
    );

    expect(events.filter((e) => e.type === 'content.start')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'content.stop')).toHaveLength(1);
    expect(
      events.filter((e) => e.type === 'content.delta').length,
    ).toBeGreaterThan(1);
  });

  it('takes usage and finish reason from the final frame only', async () => {
    const events = await collect(
      geminiDialect.decodeStream(sseFixture('gemini', 'stream.sse.txt'), op()),
    );
    const withUsage = events.filter(
      (e) => e.type === 'response.delta' && e.usage !== undefined,
    );

    expect(withUsage).toHaveLength(1);
    if (withUsage[0]?.type !== 'response.delta') return;
    expect(withUsage[0].usage?.total_tokens).toBeGreaterThan(0);
    expect(withUsage[0].finish_reason).toBe('end_turn');
  });

  it('reports no timestamp, in streaming as elsewhere', async () => {
    const events = await collect(
      geminiDialect.decodeStream(sseFixture('gemini', 'stream.sse.txt'), op()),
    );
    const start = events[0];
    expect(start?.type).toBe('response.start');
    if (start?.type !== 'response.start') return;
    expect(start.created_at).toBeNull();
    expect(start.model).toBe('gemini-3.6-flash');
  });

  it('survives being split at hostile byte offsets', async () => {
    const res = await eventsToResponse(
      geminiDialect.decodeStream(
        sseFixture('gemini', 'stream.sse.txt', 1),
        op(),
      ),
      'gemini',
    );
    expect(res.output_text).toContain('Say hello in three words');
  });
});

describe('gemini streaming — tool calls arrive whole', () => {
  /** Hand-written: the mock does not emit tool calls. */
  const TOOL_STREAM =
    'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_weather",' +
    '"args":{"city":"Paris","unit":"celsius"}}}],"role":"model"},"index":0}],' +
    '"modelVersion":"gemini-3.6-flash","responseId":"r1"}\n\n' +
    'data: {"candidates":[{"content":{"parts":[]},"finishReason":"STOP","index":0}],' +
    '"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":4,"totalTokenCount":12},' +
    '"modelVersion":"gemini-3.6-flash","responseId":"r1"}\n\n';

  it('emits start, one delta and stop together', async () => {
    // The mirror image of OpenAI: `functionCall.args` is a complete object in a
    // single frame, never split, so there is nothing to wait for.
    const events = await collect(
      geminiDialect.decodeStream(sseOf(TOOL_STREAM), op()),
    );
    const types = events.map((e) => e.type);

    expect(types).toEqual([
      'response.start',
      'content.start',
      'content.delta',
      'content.stop',
      'response.delta',
      'response.done',
    ]);
  });

  it('reassembles the call with parsed arguments', async () => {
    const res = await eventsToResponse(
      geminiDialect.decodeStream(sseOf(TOOL_STREAM), op()),
      'gemini',
    );

    const call = res.output[0]?.content[0] as OutputToolCall;
    expect(call.type).toBe('tool_call');
    expect(call.name).toBe('get_weather');
    expect(call.arguments).toEqual({ city: 'Paris', unit: 'celsius' });
    expect(call.id).toBeTruthy();
  });

  it('derives tool_use even though the frame says STOP', async () => {
    // Asymmetry 3, now in the streaming path.
    const res = await eventsToResponse(
      geminiDialect.decodeStream(sseOf(TOOL_STREAM), op()),
      'gemini',
    );
    expect(res.finish_reason).toBe('tool_use');
  });
});

describe('gemini streaming — block boundaries', () => {
  it('opens a new block when the kind of content changes', async () => {
    // Reasoning then text in consecutive frames. Both are `parts[0]`, so only the
    // kind distinguishes them.
    const mixed =
      'data: {"candidates":[{"content":{"parts":[{"text":"Thinking","thought":true}],' +
      '"role":"model"},"index":0}],"responseId":"r","modelVersion":"m"}\n\n' +
      'data: {"candidates":[{"content":{"parts":[{"text":"Answer"}],"role":"model"},' +
      '"finishReason":"STOP","index":0}],"responseId":"r","modelVersion":"m"}\n\n';

    const res = await eventsToResponse(
      geminiDialect.decodeStream(sseOf(mixed), op()),
      'gemini',
    );

    expect(res.output[0]?.content).toHaveLength(2);
    expect(res.output[0]?.content[0]).toMatchObject({ type: 'reasoning' });
    expect(res.output[0]?.content[1]).toMatchObject({ type: 'output_text' });
    // Reasoning stays out of the answer.
    expect(res.output_text).toBe('Answer');
  });

  it('closes anything still open when the stream is cut short', async () => {
    const truncated =
      'data: {"candidates":[{"content":{"parts":[{"text":"half"}],"role":"model"},' +
      '"index":0}],"responseId":"r","modelVersion":"m"}\n\n';

    const events = await collect(
      geminiDialect.decodeStream(sseOf(truncated), op()),
    );

    expect(events.filter((e) => e.type === 'content.stop')).toHaveLength(1);
    const done = events[events.length - 1];
    expect(done?.type).toBe('response.done');
    if (done?.type !== 'response.done') return;
    expect(done.response.output_text).toBe('half');
    // Never learned why it stopped, and says so.
    expect(done.response.status).toBe('in_progress');
  });
});

describe('gemini streaming — agrees with OpenAI', () => {
  it('produces the same IR from two different streaming formats', async () => {
    // The pivot test, now on the streaming path: named SSE events with explicit
    // boundaries on one side, envelope-wrapped fragments on the other.
    const fromGemini = await eventsToResponse(
      geminiDialect.decodeStream(sseFixture('gemini', 'stream.sse.txt'), op()),
      'gemini',
    );
    const fromOpenAI = await eventsToResponse(
      openaiDialect.decodeStream(
        sseFixture('openai', 'chat-stream.sse.txt'),
        openaiDialect.decodeRequest({
          method: 'POST',
          path: '/v1/chat/completions',
          body: {
            model: 'gpt-4o-mini',
            messages: [{ role: 'user', content: 'hi' }],
            stream: true,
          },
        }),
      ),
      'openai',
    );

    expect(fromGemini.output_text).toBe(fromOpenAI.output_text);
    expect(fromGemini.finish_reason).toBe(fromOpenAI.finish_reason);
    expect(fromGemini.status).toBe(fromOpenAI.status);
  });
});

describe('gemini streaming — the thoughtSignature survives', () => {
  /**
   * Same defect as the non-streaming path: a caller who reads a stream and then
   * replays the call needs the signature, or the second turn is a 400.
   *
   * Nothing extra is needed to keep it: `ResponseAccumulator.finalisePart` only
   * overwrites `arguments` and `raw_arguments` when a block closes, so a field set
   * on the opening part reaches `response.done` untouched.
   */
  const SIGNED_TOOL_STREAM =
    'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_weather",' +
    '"args":{"city":"Paris"}},"thoughtSignature":"sig-stream"}],"role":"model"},"index":0}],' +
    '"modelVersion":"gemini-3.6-flash","responseId":"r1"}\n\n' +
    'data: {"candidates":[{"content":{"parts":[]},"finishReason":"STOP","index":0}],' +
    '"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":4,"totalTokenCount":12},' +
    '"modelVersion":"gemini-3.6-flash","responseId":"r1"}\n\n';

  it('seeds it on the opening content.start', async () => {
    const events = await collect(
      geminiDialect.decodeStream(sseOf(SIGNED_TOOL_STREAM), op()),
    );
    const start = events.find((e) => e.type === 'content.start');

    expect(start?.type === 'content.start' && start.part).toMatchObject({
      type: 'tool_call',
      name: 'get_weather',
      signature: 'sig-stream',
    });
  });

  it('reaches the accumulated response, alongside the parsed arguments', async () => {
    const res = await eventsToResponse(
      geminiDialect.decodeStream(sseOf(SIGNED_TOOL_STREAM), op()),
      'gemini',
    );
    const call = res.output[0]?.content.find(
      (p): p is OutputToolCall => p.type === 'tool_call',
    );

    expect(call?.signature).toBe('sig-stream');
    // finalisePart still did its job.
    expect(call?.arguments).toEqual({ city: 'Paris' });
  });

  it('re-emits it as a sibling of functionCall when encoding a stream', async () => {
    const bytes: Uint8Array[] = [];
    for await (const chunk of geminiDialect.encodeStream(
      geminiDialect.decodeStream(sseOf(SIGNED_TOOL_STREAM), op()),
      op(),
    )) {
      bytes.push(chunk);
    }

    const frames = new TextDecoder()
      .decode(new Uint8Array(bytes.flatMap((b) => [...b])))
      .split('\n\n')
      .filter((f) => f.startsWith('data: '))
      .map((f) => JSON.parse(f.slice('data: '.length)));

    const part = frames
      .flatMap((f) => f.candidates?.[0]?.content?.parts ?? [])
      .find((p: Record<string, unknown>) => p.functionCall !== undefined);

    expect(part.thoughtSignature).toBe('sig-stream');
    expect(part.functionCall).toEqual({
      name: 'get_weather',
      args: { city: 'Paris' },
    });
  });

  it('omits it when the frame carries none', async () => {
    const res = await eventsToResponse(
      geminiDialect.decodeStream(
        sseOf(SIGNED_TOOL_STREAM.replace(',"thoughtSignature":"sig-stream"', '')),
        op(),
      ),
      'gemini',
    );
    const call = res.output[0]?.content.find(
      (p): p is OutputToolCall => p.type === 'tool_call',
    );

    expect(call).not.toHaveProperty('signature');
  });
});
