import { describe, it, expect } from 'vitest';
import { eventsToResponse } from '@axium-lab/helix';
import type {
  HelixEvent,
  HelixRequest,
  HelixResponse,
} from '@axium-lab/helix';
import {
  OPENAI_MODEL,
  GEMINI_MODEL,
  NO_OPENAI_KEY,
  NO_GEMINI_KEY,
  TIMEOUT_MS,
  openaiProbe,
  geminiProbe,
} from './shared.js';

/**
 * One streamed request, sent to both providers.
 *
 *   npm run test:manual -- streaming
 *
 * The two SSE formats have nothing in common. OpenAI's `chat/completions` emits
 * anonymous `chat.completion.chunk` objects and closes with a `[DONE]` sentinel;
 * Gemini emits whole `GenerateContentResponse` objects over `?alt=sse` and closes
 * with nothing at all. Both arrive here as the same seven `HelixEvent` types.
 */
const PROMPT: Omit<HelixRequest, 'model'> = {
  instructions: 'Be concise. No preamble.',
  input: [
    {
      role: 'user',
      content: [
        // Long enough that both providers usually chop it into several deltas,
        // which is what makes the histogram below worth reading.
        { type: 'input_text', text: 'Count from 1 to 20, one number per line.' },
      ],
    },
  ],
  // Room for the reasoning the Gemini 3.x models spend before the first token.
  max_output_tokens: 512,
};

interface Drained {
  types: string[];
  text: string;
  done: HelixResponse | undefined;
}

/** Consumes a stream, keeping only what both providers must agree on. */
async function drain(events: AsyncIterable<HelixEvent>): Promise<Drained> {
  const types: string[] = [];
  let text = '';
  let done: HelixResponse | undefined;

  for await (const event of events) {
    types.push(event.type);

    if (event.type === 'content.delta' && event.delta.type === 'text') {
      text += event.delta.text;
    }
    if (event.type === 'response.done') done = event.response;
    // A mid-stream failure is an event, not a throw — so raise it deliberately.
    if (event.type === 'error') throw event.error;
  }

  return { types, text, done };
}

function expectWellFormedStream(r: Drained): void {
  // The envelope: one start, one done, in that order.
  expect(r.types[0]).toBe('response.start');
  expect(r.types.at(-1)).toBe('response.done');

  // At least one delta carried the text. Deliberately not "more than one": how
  // finely a provider chops a response is its own business and varies per call —
  // Gemini returned this same prompt in two deltas once and in one the next time.
  // Asserting a chunk count would be testing Google's mood, not Helix.
  expect(r.types.filter((t) => t === 'content.delta').length).toBeGreaterThan(0);
  expect(r.text.length).toBeGreaterThan(0);

  // The claim that matters: the deltas concatenated equal the response the
  // accumulator assembled. If these ever diverge, `response.done` is lying.
  expect(r.done?.output_text).toBe(r.text);
}

/** Which event types showed up, and how many of each. */
function histogram(types: string[]): Record<string, number> {
  return types.reduce<Record<string, number>>(
    (acc, t) => ({ ...acc, [t]: (acc[t] ?? 0) + 1 }),
    {},
  );
}

describe.skipIf(NO_OPENAI_KEY)(
  'openai — streaming (needs HELIX_OPENAI_API_KEY)',
  () => {
    const { helix } = openaiProbe();

    it(
      'streams deltas that add up to the final response',
      async () => {
        const r = await drain(
          helix.responses.stream({ ...PROMPT, model: OPENAI_MODEL }),
        );

        console.log('------------- openai / stream -------------');
        console.log(histogram(r.types));
        console.log(JSON.stringify(r.text));
        console.log('-------------------------------------------');

        expectWellFormedStream(r);

        // **Not a bug, but a real asymmetry.** OpenAI sends no usage while
        // streaming unless the request asked for it, so the assembled response
        // reports zeros. Gemini reports usage on every chunk, unasked.
        expect(r.done?.usage.total_tokens).toBe(0);
      },
      TIMEOUT_MS,
    );

    it(
      'reports usage when the request asks for it',
      async () => {
        // `stream_options` has no home in the IR — it is an OpenAI transport
        // detail — so it travels in `passthrough`, verbatim. The decoder already
        // knows how to read the usage-only chunk it produces.
        const r = await drain(
          helix.responses.stream({
            ...PROMPT,
            model: OPENAI_MODEL,
            passthrough: { stream_options: { include_usage: true } },
          }),
        );

        console.log('openai / stream + include_usage:', r.done?.usage);

        expectWellFormedStream(r);
        expect(r.done?.usage.total_tokens).toBeGreaterThan(0);
      },
      TIMEOUT_MS,
    );

    /** `create` is `stream` drained to its end — this is that, spelled out. */
    it.skip(
      'collapses the stream into one response',
      async () => {
        const res = await eventsToResponse(
          helix.responses.stream({ ...PROMPT, model: OPENAI_MODEL }),
          'openai',
        );
        console.log(res.output_text, res.usage);
        expect(res.status).toBe('completed');
      },
      TIMEOUT_MS,
    );
  },
);

describe.skipIf(NO_GEMINI_KEY)(
  'gemini — streaming (needs HELIX_GEMINI_API_KEY)',
  () => {
    const { helix } = geminiProbe();

    it(
      'streams deltas that add up to the final response',
      async () => {
        const r = await drain(
          helix.responses.stream({ ...PROMPT, model: GEMINI_MODEL }),
        );

        console.log('------------- gemini / stream -------------');
        console.log(histogram(r.types));
        console.log(JSON.stringify(r.text));
        console.log('usage:', r.done?.usage);
        console.log('-------------------------------------------');

        expectWellFormedStream(r);

        // The other side of the asymmetry: nothing had to be asked for.
        expect(r.done?.usage.total_tokens).toBeGreaterThan(0);
      },
      TIMEOUT_MS,
    );

    it.skip(
      'collapses the stream into one response',
      async () => {
        const res = await eventsToResponse(
          helix.responses.stream({ ...PROMPT, model: GEMINI_MODEL }),
          'gemini',
        );
        console.log(res.output_text, res.usage);
        expect(res.status).toBe('completed');
      },
      TIMEOUT_MS,
    );
  },
);
