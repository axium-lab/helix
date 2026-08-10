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
     * **A real gap in the IR, not a flaky test.** Gemini 3.x attaches a
     * `thoughtSignature` to the `functionCall` part and *requires* it back when
     * that call is replayed. The dialect reads `thoughtSignature` only off
     * reasoning parts (`gemini/response.ts:134`) and `OutputToolCall` has no
     * field to carry one, so the signature is dropped and the second turn is
     * rejected:
     *
     *   Function call is missing a thought_signature in functionCall parts.
     *
     * `it.fails` because the failure is the current, documented truth: this goes
     * red the day the round trip starts working, which is the reminder to delete
     * it. The signature does survive in `metadata.raw`, so a caller can work
     * around it today by putting it back through `passthrough`.
     */
    it.fails(
      'completes the round trip — blocked: thoughtSignature is dropped',
      async () => {
        const trip = await roundTrip(helix, GEMINI_MODEL);
        expectToolRoundTrip(trip);
      },
      TIMEOUT_MS,
    );
  },
);
