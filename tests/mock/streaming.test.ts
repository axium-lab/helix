import { describe, it, expect } from 'vitest';
import { openaiDialect, geminiDialect, anthropicDialect } from '../../src/dialects/index.js';
import {
  OpenAICompatibleTransport,
  GeminiTransport,
  AnthropicTransport,
  FoundryAnthropicTransport,
  parseSse,
} from '../../src/transports/index.js';
import type { SseFrame } from '../../src/transports/index.js';
import { Helix } from '../../src/sdk/index.js';
import { eventsToResponse } from '../../src/core/index.js';
import type { HelixEvent } from '../../src/core/index.js';
import { MOCK, SKIP_MOCK, NETWORK_TIMEOUT_MS } from '../helpers/mock-server.js';
import { generation } from '../helpers/ir.js';

/**
 * SSE framing against a real server.
 *
 * `decodeStream` is not implemented yet, so this stops one layer below it and
 * exercises `performStreamRequest` + `parseSse` on live frames. Two things come out
 * of it:
 *
 * 1. The transport and the SSE parser work against a server we did not write.
 * 2. **Evidence for the streaming phase.** The asymmetry documented in `events.ts`
 *    was written from provider docs; these tests assert it against real traffic, so
 *    the event IR will be designed against observed behaviour rather than belief.
 */

async function collectFrames(
  chunks: AsyncIterable<Uint8Array>,
  limit = 50,
): Promise<SseFrame[]> {
  const frames: SseFrame[] = [];
  for await (const frame of parseSse(chunks)) {
    frames.push(frame);
    if (frames.length >= limit) break;
  }
  return frames;
}

describe.skipIf(SKIP_MOCK)('SSE streaming against llm-mock', () => {
  const openaiTransport = new OpenAICompatibleTransport({
    baseUrl: MOCK.openaiBaseUrl,
    apiKey: MOCK.apiKey,
  });
  const geminiTransport = new GeminiTransport({
    apiKey: MOCK.apiKey,
    baseUrl: MOCK.geminiBaseUrl,
  });
  const anthropicTransport = new AnthropicTransport({
    apiKey: MOCK.apiKey,
    baseUrl: MOCK.anthropicBaseUrl,
  });

  describe('anthropic', () => {
    const op = () =>
      anthropicDialect.decodeRequest({
        method: 'POST',
        path: '/v1/messages',
        body: {
          model: 'claude-haiku-5-5',
          max_tokens: 32,
          messages: [{ role: 'user', content: 'Say hello.' }],
          stream: true,
        },
      });

    it(
      'streams named events from message_start to message_stop',
      async () => {
        const { wire } = anthropicDialect.encodeRequest(op());
        const frames = await collectFrames(anthropicTransport.sendStream(wire));

        // Named events — the reason SseFrame.event exists.
        expect(frames[0]?.event).toBe('message_start');
        expect(frames[frames.length - 1]?.event).toBe('message_stop');
        expect(frames.every((f) => f.event !== undefined)).toBe(true);
        // And the payload repeats the name.
        for (const frame of frames) {
          expect((JSON.parse(frame.data) as { type: string }).type).toBe(frame.event);
        }
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'decodes to the same response the non-streaming call gives',
      async () => {
        const { wire } = anthropicDialect.encodeRequest(op());
        const res = await eventsToResponse(
          anthropicDialect.decodeStream(anthropicTransport.sendStream(wire), op()),
          'anthropic',
        );

        expect(res.output_text).toContain('Say hello.');
        expect(res.finish_reason).toBe('end_turn');
        expect(res.status).toBe('completed');
        expect(res.usage.input_tokens).toBeGreaterThan(0);
        expect(res.usage.output_tokens).toBeGreaterThan(0);
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'streams through the SDK',
      async () => {
        const helix = new Helix({ transport: anthropicTransport });
        const types: HelixEvent['type'][] = [];
        let done: HelixEvent | undefined;
        for await (const event of helix.responses.stream({
          model: 'claude-haiku-5-5',
          input: [{ role: 'user', content: [{ type: 'input_text', text: 'Say hello.' }] }],
          max_output_tokens: 32,
        })) {
          types.push(event.type);
          done = event;
        }
        expect(types[0]).toBe('response.start');
        expect(done?.type).toBe('response.done');
        if (done?.type === 'response.done') {
          expect(done.response.output_text).toContain('Say hello.');
        }
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  describe('openai', () => {
    it(
      'streams deltas and terminates with [DONE]',
      async () => {
        const decoded = openaiDialect.decodeRequest({
          method: 'POST',
          path: '/v1/chat/completions',
          body: {
            model: 'gpt-4o-mini',
            messages: [{ role: 'user', content: 'Say hello.' }],
            stream: true,
          },
        });
        expect(decoded.operation === 'responses.create' && decoded.stream).toBe(
          true,
        );

        const { wire } = openaiDialect.encodeRequest(decoded);
        expect((wire.body as Record<string, unknown>).stream).toBe(true);

        const frames = await collectFrames(openaiTransport.sendStream(wire));

        expect(frames.length).toBeGreaterThan(1);

        // `[DONE]` is an OpenAI convention, not part of SSE, which is why parseSse
        // hands it over as an ordinary frame for the dialect to interpret.
        expect(frames[frames.length - 1]?.data).toBe('[DONE]');

        // No named events on this dialect — the reason SseFrame.event is optional.
        expect(frames.every((f) => f.event === undefined)).toBe(true);

        const payloads = frames
          .filter((f) => f.data !== '[DONE]')
          .map((f) => JSON.parse(f.data) as Record<string, any>);

        expect(payloads[0]?.object).toBe('chat.completion.chunk');
        // Incremental: each chunk carries a `delta`, not a whole message.
        expect(payloads.some((p) => p.choices?.[0]?.delta !== undefined)).toBe(
          true,
        );
        expect(
          payloads.map((p) => p.choices?.[0]?.delta?.content ?? '').join(''),
        ).toContain('Say hello.');
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'keeps one response id across every chunk',
      async () => {
        // What lets an accumulator know the frames belong together.
        const decoded = openaiDialect.decodeRequest({
          method: 'POST',
          path: '/v1/chat/completions',
          body: {
            model: 'gpt-4o-mini',
            messages: [{ role: 'user', content: 'hi' }],
            stream: true,
          },
        });
        const { wire } = openaiDialect.encodeRequest(decoded);

        const ids = (await collectFrames(openaiTransport.sendStream(wire)))
          .filter((f) => f.data !== '[DONE]')
          .map((f) => (JSON.parse(f.data) as { id: string }).id);

        expect(new Set(ids).size).toBe(1);
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  describe('gemini', () => {
    /** A prompt long enough that the answer cannot fit in one frame. */
    const LONG = 'Say hello in three words please';

    const streamGemini = (text: string) => {
      const decoded = geminiDialect.decodeRequest({
        method: 'POST',
        path: '/v1beta/models/gemini-3.6-flash:streamGenerateContent',
        body: { contents: [{ role: 'user', parts: [{ text }] }] },
      });
      const { wire } = geminiDialect.encodeRequest(decoded);
      return { decoded, wire };
    };

    it(
      'wraps incremental text in a structurally complete response',
      async () => {
        // **The asymmetry, corrected against live traffic.** `events.ts` originally
        // claimed Gemini sends whole snapshots that a dialect would have to *diff*.
        // It does not: each frame carries a **fragment** of text inside a complete
        // response envelope, so the text concatenates exactly like OpenAI's deltas.
        // The real difference is only the wrapper — which makes the streaming phase
        // considerably simpler than assumed.
        const { wire } = streamGemini(LONG);
        // Without alt=sse the endpoint answers with one JSON array instead of a
        // stream, so this parameter is what makes the response incremental at all.
        expect(wire.query).toEqual({ alt: 'sse' });

        const frames = await collectFrames(geminiTransport.sendStream(wire));
        expect(frames.length).toBeGreaterThan(1);

        const payloads = frames.map(
          (f) => JSON.parse(f.data) as Record<string, any>,
        );

        // No single frame holds the whole answer...
        expect(payloads[0]?.candidates[0].content.parts[0].text).not.toContain(
          LONG,
        );
        // ...but concatenating them does. Concatenate, do not diff.
        const text = payloads
          .map((p) => p.candidates[0].content.parts[0].text as string)
          .join('');
        expect(text).toContain(LONG);

        // Every frame is structurally a full response: role included, so a decoder
        // never has to guess.
        expect(
          payloads.every((p) => p.candidates[0].content.role === 'model'),
        ).toBe(true);
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'sends finishReason and usage only in the last frame',
      async () => {
        // Which is what a `response.delta` event has to be built from, and why it is
        // a separate event kind rather than something on every frame.
        const { wire } = streamGemini(LONG);
        const payloads = (
          await collectFrames(geminiTransport.sendStream(wire))
        ).map((f) => JSON.parse(f.data) as Record<string, any>);

        const withFinish = payloads.filter(
          (p) => p.candidates[0].finishReason !== undefined,
        );
        expect(withFinish).toHaveLength(1);
        expect(withFinish[0]).toBe(payloads[payloads.length - 1]);
        expect(withFinish[0]?.candidates[0].finishReason).toBe('STOP');

        const withUsage = payloads.filter((p) => p.usageMetadata !== undefined);
        expect(withUsage).toHaveLength(1);
        expect(withUsage[0]?.usageMetadata.totalTokenCount).toBeGreaterThan(0);
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'repeats responseId on every frame and sends no [DONE]',
      async () => {
        const { wire } = streamGemini(LONG);
        const frames = await collectFrames(geminiTransport.sendStream(wire));

        // `[DONE]` is an OpenAI invention: another reason it cannot live in the SSE
        // layer. Gemini's terminator is the frame carrying a finishReason.
        expect(frames.some((f) => f.data === '[DONE]')).toBe(false);

        const ids = frames.map(
          (f) => (JSON.parse(f.data) as { responseId: string }).responseId,
        );
        expect(new Set(ids).size).toBe(1);
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'lets the non-streaming decoder read a single frame, partially',
      async () => {
        // A real consequence of the envelope being complete: `decodeGenerateResponse`
        // already understands one frame. Useful for the last frame, where the
        // metadata lives — but the text it yields is only that fragment, so it is not
        // a substitute for accumulating.
        const { decoded, wire } = streamGemini(LONG);
        const frames = await collectFrames(geminiTransport.sendStream(wire));

        const first = generation(geminiDialect.decodeResponse(
          { status: 200, body: JSON.parse(frames[0]?.data ?? '{}') },
          decoded,
        ));
        expect(first.output_text.length).toBeGreaterThan(0);
        expect(first.output_text).not.toContain(LONG);
        // No finishReason in an early frame, so the IR reports none.
        expect(first.finish_reason).toBeNull();

        const last = generation(geminiDialect.decodeResponse(
          {
            status: 200,
            body: JSON.parse(frames[frames.length - 1]?.data ?? '{}'),
          },
          decoded,
        ));
        expect(last.finish_reason).toBe('end_turn');
        expect(last.usage.total_tokens).toBeGreaterThan(0);
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  describe('transport behaviour under streaming', () => {
    it(
      'asks for an event stream and authenticates',
      async () => {
        // Both are the transport's job. If auth were missing the server would 401
        // before any frame arrived.
        const { wire } = openaiDialect.encodeRequest(
          openaiDialect.decodeRequest({
            method: 'POST',
            path: '/v1/chat/completions',
            body: {
              model: 'gpt-4o-mini',
              messages: [{ role: 'user', content: 'hi' }],
              stream: true,
            },
          }),
        );

        const frames = await collectFrames(openaiTransport.sendStream(wire), 1);
        expect(frames).toHaveLength(1);
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'throws before yielding when credentials are rejected',
      async () => {
        const bad = new OpenAICompatibleTransport({
          baseUrl: MOCK.openaiBaseUrl,
          apiKey: MOCK.invalidApiKey,
        });
        const { wire } = openaiDialect.encodeRequest(
          openaiDialect.decodeRequest({
            method: 'POST',
            path: '/v1/chat/completions',
            body: {
              model: 'gpt-4o-mini',
              messages: [{ role: 'user', content: 'hi' }],
              stream: true,
            },
          }),
        );

        await expect(async () => {
          for await (const _ of bad.sendStream(wire)) {
            expect.unreachable('should not yield');
          }
        }).rejects.toThrow(/rejected the streaming request/);
      },
      NETWORK_TIMEOUT_MS,
    );
  });
});

/**
 * The full streaming path against a live server.
 *
 * The tiers above exercise the transport and the SSE parser; this one goes through
 * the dialects and the SDK, so a decoder that only works on captured fixtures fails
 * here.
 */
describe.skipIf(SKIP_MOCK)('streaming through Helix', () => {
  const openaiHelix = () =>
    new Helix({
      transport: new OpenAICompatibleTransport({
        baseUrl: MOCK.openaiBaseUrl,
        apiKey: MOCK.apiKey,
      }),
    });

  const geminiHelix = () =>
    new Helix({
      transport: new GeminiTransport({
        apiKey: MOCK.apiKey,
        baseUrl: MOCK.geminiBaseUrl,
      }),
    });

  const PROMPT = {
    instructions: 'Be brief.',
    input: [
      {
        role: 'user' as const,
        content: [
          { type: 'input_text' as const, text: 'Say hello in three words' },
        ],
      },
    ],
  };

  it(
    'streams events from OpenAI and assembles them',
    async () => {
      const events: HelixEvent[] = [];
      for await (const event of openaiHelix().responses.stream({
        ...PROMPT,
        model: 'gpt-4o-mini',
      })) {
        events.push(event);
      }

      expect(events[0]?.type).toBe('response.start');
      expect(events.filter((e) => e.type === 'content.delta').length)
        .toBeGreaterThan(0);

      const done = events[events.length - 1];
      expect(done?.type).toBe('response.done');
      if (done?.type !== 'response.done') return;
      expect(done.response.output_text).toContain('Say hello in three words');
      expect(done.response.status).toBe('completed');
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'streams events from Gemini and assembles them',
    async () => {
      const res = await eventsToResponse(
        geminiHelix().responses.stream({
          ...PROMPT,
          model: 'gemini-3.6-flash',
        }),
        'gemini',
      );

      expect(res.output_text).toContain('Say hello in three words');
      expect(res.finish_reason).toBe('end_turn');
      expect(res.usage.total_tokens).toBeGreaterThan(0);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'agrees with the non-streaming path on the same server',
    async () => {
      // The strongest end-to-end check available: two different wire protocols
      // against one provider must produce the same answer.
      const helix = openaiHelix();
      const params = { ...PROMPT, model: 'gpt-4o-mini' };

      const [streamed, waited] = await Promise.all([
        eventsToResponse(helix.responses.stream(params), 'openai'),
        helix.responses.create(params),
      ]);

      expect(streamed.output_text).toBe(waited.output_text);
      expect(streamed.finish_reason).toBe(waited.finish_reason);
      expect(streamed.status).toBe(waited.status);
      expect(streamed.model).toBe(waited.model);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'streams the responses surface too',
    async () => {
      // Same dialect, a completely different event vocabulary on the wire.
      const op = openaiDialect.decodeRequest({
        method: 'POST',
        path: '/v1/responses',
        body: { model: 'gpt-4o-mini', input: 'Say hello in three words', stream: true },
      });
      const { wire } = openaiDialect.encodeRequest(op);
      const transport = new OpenAICompatibleTransport({
        baseUrl: MOCK.openaiBaseUrl,
        apiKey: MOCK.apiKey,
      });

      const res = await eventsToResponse(
        openaiDialect.decodeStream(transport.sendStream(wire), op),
        'openai',
      );

      expect(res.output_text).toContain('Say hello in three words');
      expect(res.id).toMatch(/^resp_/);
    },
    NETWORK_TIMEOUT_MS,
  );
});

describe.skipIf(SKIP_MOCK)('streaming proxy over real HTTP', () => {
  it(
    'serves an OpenAI client from a live Gemini stream',
    async () => {
      // The whole point of the project, streaming: a client speaking one format,
      // a provider speaking another, over a real connection.
      const inbound = {
        method: 'POST' as const,
        path: '/v1/chat/completions',
        body: {
          model: 'gemini-3.6-flash',
          messages: [{ role: 'user', content: 'Say hello in three words' }],
          stream: true,
        },
      };

      const decoded = openaiDialect.decodeRequest(inbound);
      const { wire } = geminiDialect.encodeRequest(decoded);
      expect(wire.query).toEqual({ alt: 'sse' });

      const upstream = new GeminiTransport({
        apiKey: MOCK.apiKey,
        baseUrl: MOCK.geminiBaseUrl,
      }).sendStream(wire);

      // Gemini bytes → IR events → OpenAI bytes.
      const events = geminiDialect.decodeStream(upstream, decoded);
      const outbound = openaiDialect.encodeStream(events, decoded);

      const frames: string[] = [];
      for await (const frame of parseSse(outbound)) frames.push(frame.data);

      // The client sees OpenAI's own conventions, start to finish.
      expect(frames[frames.length - 1]).toBe('[DONE]');
      const first = JSON.parse(frames[0] ?? '{}');
      expect(first.object).toBe('chat.completion.chunk');
      expect(first.choices[0].delta.role).toBe('assistant');

      const text = frames
        .filter((f) => f !== '[DONE]')
        .map((f) => JSON.parse(f) as Record<string, any>)
        .map((c) => c.choices?.[0]?.delta?.content ?? '')
        .join('');
      expect(text).toContain('Say hello in three words');
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'serves a Gemini client from a live OpenAI stream',
    async () => {
      const decoded = geminiDialect.decodeRequest({
        method: 'POST',
        path: '/v1beta/models/gpt-4o-mini:streamGenerateContent',
        body: {
          contents: [
            { role: 'user', parts: [{ text: 'Say hello in three words' }] },
          ],
        },
      });
      const { wire } = openaiDialect.encodeRequest(decoded);

      const upstream = new OpenAICompatibleTransport({
        baseUrl: MOCK.openaiBaseUrl,
        apiKey: MOCK.apiKey,
      }).sendStream(wire);

      const outbound = geminiDialect.encodeStream(
        openaiDialect.decodeStream(upstream, decoded),
        decoded,
      );

      const payloads: Record<string, any>[] = [];
      for await (const frame of parseSse(outbound)) {
        payloads.push(JSON.parse(frame.data));
      }

      const text = payloads
        .map((p) => p.candidates?.[0]?.content?.parts?.[0]?.text ?? '')
        .join('');
      expect(text).toContain('Say hello in three words');
      // Gemini's terminator: a frame carrying a finishReason, no sentinel.
      expect(payloads[payloads.length - 1]?.candidates[0].finishReason).toBe(
        'STOP',
      );
    },
    NETWORK_TIMEOUT_MS,
  );
});

describe.skipIf(SKIP_MOCK)('Foundry Anthropic streaming against llm-mock', () => {
  // Both credential families, since the mock accepts the same key as
  // `x-api-key` and as a bearer — the latter standing in for Entra ID.
  it.each([
    ['x-api-key', { apiKey: MOCK.apiKey }],
    ['a bearer token', { accessToken: MOCK.apiKey }],
  ] as const)(
    'streams through the /anthropic prefix with %s and accumulates to a response',
    async (_label, credential) => {
      const helix = new Helix({
        transport: new FoundryAnthropicTransport({ ...credential, baseUrl: MOCK.root }),
      });
      const events: HelixEvent[] = [];
      for await (const event of helix.responses.stream({
        model: 'claude-haiku-5-5',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'Say hello.' }] }],
        max_output_tokens: 32,
      })) {
        events.push(event);
      }

      const last = events[events.length - 1];
      expect(last?.type).toBe('response.done');
      if (last?.type === 'response.done') {
        expect(last.response.status).toBe('completed');
        expect(last.response.output_text).toContain('Say hello.');
        expect(last.response.metadata.provider).toBe('anthropic');
      }
    },
    NETWORK_TIMEOUT_MS,
  );
});
