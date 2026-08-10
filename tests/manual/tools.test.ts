import { describe, it, expect } from 'vitest';
import type {
  Helix,
  HelixRequest,
  HelixResponse,
  HelixTool,
  OutputToolCall,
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
 * One tool, one round trip, sent to both providers.
 *
 *   npm run test:manual -- tools
 *
 * Two turns: the model asks for the tool, we answer with a result, the model
 * speaks. That second turn is where the IR earns its keep — the two providers
 * correlate a call with its result in incompatible ways, and both are fed from
 * the same objects here.
 */
const WEATHER_TOOL: HelixTool = {
  type: 'function',
  name: 'get_weather',
  description: 'Current weather for a city.',
  parameters: {
    type: 'object',
    properties: {
      city: { type: 'string', description: 'City name.' },
    },
    required: ['city'],
  },
};

const ASK: Omit<HelixRequest, 'model'> = {
  instructions: 'Use the available tools when they apply. Be concise.',
  input: [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: "What's the weather in Valencia, Spain?" },
      ],
    },
  ],
  tools: [WEATHER_TOOL],
  max_output_tokens: 512,
};

/** What the tool "returns". Same payload for both providers. */
const TOOL_RESULT = { city: 'Valencia', tempC: 29, sky: 'sunny' };

function toolCallsIn(res: HelixResponse): OutputToolCall[] {
  return res.output
    .flatMap((item) => item.content)
    .filter((part): part is OutputToolCall => part.type === 'tool_call');
}

interface RoundTrip {
  first: HelixResponse;
  call: OutputToolCall;
  second: HelixResponse;
}

/**
 * The whole exchange, written once.
 *
 * Note the replay: `call` goes back in verbatim as assistant content, because
 * `OutputToolCall` and `InputToolCall` are the same shape — a move, not a
 * conversion. And the result carries **both** `tool_call_id` and `name`, since
 * OpenAI correlates by id and Gemini has no ids at all and correlates by name.
 */
async function firstTurn(
  helix: Helix,
  model: string,
): Promise<{ first: HelixResponse; call: OutputToolCall }> {
  const first = await helix.responses.create({ ...ASK, model });

  const call = toolCallsIn(first)[0];
  if (call === undefined) {
    throw new Error(
      `the model answered without calling the tool: ${first.output_text}`,
    );
  }
  return { first, call };
}

async function roundTrip(helix: Helix, model: string): Promise<RoundTrip> {
  const { first, call } = await firstTurn(helix, model);

  const second = await helix.responses.create({
    ...ASK,
    model,
    input: [
      ...ASK.input,
      { role: 'assistant', content: [call] },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_call_id: call.id,
            name: call.name,
            content: TOOL_RESULT,
          },
        ],
      },
    ],
  });

  return { first, call, second };
}

function expectToolRequested(first: HelixResponse, call: OutputToolCall): void {
  // Derived, never trusted: OpenAI reports `tool_calls` here and Gemini reports
  // `STOP`, so this asserts the dialect inspected the parts instead.
  expect(first.finish_reason).toBe('tool_use');

  expect(call.name).toBe('get_weather');
  expect(String((call.arguments as { city?: unknown }).city)).toMatch(
    /valencia/i,
  );
}

function expectToolRoundTrip({ first, call, second }: RoundTrip): void {
  expectToolRequested(first, call);

  // The model saw the result and spoke.
  expect(second.finish_reason).toBe('end_turn');
  expect(second.output_text).toMatch(/29|sunny|soleado/i);
}

/** The two asymmetries this exchange exposes, printed rather than asserted. */
function report(label: string, { call, second }: RoundTrip): void {
  console.log(`------------- ${label} / tools -------------`);
  console.log({
    // Asymmetry 1: Gemini sends no id, so the dialect synthesises one.
    id: call.id,
    name: call.name,
    // Asymmetry 2: OpenAI sends a JSON string, Gemini sends an object. Both are
    // parsed into `arguments`; `raw_arguments` only exists where one was sent.
    arguments: call.arguments,
    raw_arguments: call.raw_arguments ?? '(none — provider sent an object)',
  });
  console.log('answer:', second.output_text);
  console.log('--------------------------------------------');
}

describe.skipIf(NO_OPENAI_KEY)(
  'openai — tools (needs HELIX_OPENAI_API_KEY)',
  () => {
    const { helix } = openaiProbe();

    it(
      'calls the tool and uses the result',
      async () => {
        const trip = await roundTrip(helix, OPENAI_MODEL);
        report('openai', trip);
        expectToolRoundTrip(trip);
        // OpenAI streams arguments as a JSON string, kept verbatim.
        expect(trip.call.raw_arguments).toBeTypeOf('string');
      },
      TIMEOUT_MS,
    );
  },
);

describe.skipIf(NO_GEMINI_KEY)(
  'gemini — tools (needs HELIX_GEMINI_API_KEY)',
  () => {
    const { helix } = geminiProbe();

    it(
      'asks for the tool',
      async () => {
        const { first, call } = await firstTurn(helix, GEMINI_MODEL);

        console.log('------------- gemini / tools -------------');
        console.log({
          id: call.id,
          name: call.name,
          arguments: call.arguments,
          raw_arguments:
            call.raw_arguments ?? '(none — provider sent an object)',
        });
        console.log('-----------------------------------------');

        expectToolRequested(first, call);
        // Gemini sends `args` as an object, so there is no original string.
        expect(call.raw_arguments).toBeUndefined();
      },
      TIMEOUT_MS,
    );

    /**
     * Was `it.fails` until the signature was wired through.
     *
     * Gemini 3.x attaches a `thoughtSignature` to the `functionCall` part and
     * requires it back when that call is replayed; the dialect used to read that
     * key only off reasoning parts, so the second turn came back as
     * `400 Function call is missing a thought_signature in functionCall parts`.
     * `OutputToolCall.signature` now carries it and the encoder re-emits it as a
     * sibling of `functionCall`.
     *
     * Measured against `gemini-3.6-flash` on 2026-08-10: the signature is
     * **necessary and sufficient** — replaying with it succeeds, replaying with the
     * `id` but no signature still fails, and the `id` is ignored either way.
     *
     * `roundTrip` replays `call` verbatim, which is what makes this work without
     * any special handling by the caller: `OutputToolCall` and `InputToolCall` are
     * the same shape, signature included.
     */
    it(
      'completes the round trip',
      async () => {
        const trip = await roundTrip(helix, GEMINI_MODEL);
        expectToolRoundTrip(trip);

        // The field that unblocked it. Absent would mean the provider stopped
        // sending one, not that the fix regressed.
        expect(trip.call.signature).toBeTypeOf('string');
        report('gemini', trip);
      },
      TIMEOUT_MS,
    );
  },
);
