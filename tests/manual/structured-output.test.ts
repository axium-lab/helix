import { describe, it, expect } from 'vitest';
import type { HelixRequest, HelixResponse } from '@axium-lab/helix';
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
 * One structured-output request, written once and sent to both providers.
 *
 *   npm run test:manual -- structured-output
 *
 * This is the whole claim of the agnostic SDK in a single object: below, the only
 * difference between the two calls is `model` and which transport the `Helix` was
 * built with. The schema is not restated per provider, and neither are the
 * assertions.
 *
 * The two wire formats are nothing alike. OpenAI takes
 * `response_format.json_schema` with a name and a `strict` flag; Gemini takes
 * `generationConfig.responseSchema` plus `responseMimeType: 'application/json'`,
 * has no name for a schema and no strict flag at all. Both are reached from here.
 */
const STRUCTURED: Omit<HelixRequest, 'model'> = {
  instructions: 'Reply only with the JSON object the schema describes.',
  input: [
    {
      role: 'user',
      content: [{ type: 'input_text', text: 'Facts about Valencia, Spain.' }],
    },
  ],
  text: {
    format: {
      type: 'json_schema',
      name: 'city_facts',
      schema: {
        type: 'object',
        properties: {
          city: { type: 'string' },
          country: { type: 'string' },
          population_millions: { type: 'number' },
        },
        required: ['city', 'country', 'population_millions'],
        // The key OpenAI's structured-output docs recommend — and that Gemini
        // rejects outright, since it accepts a subset of OpenAPI Schema rather
        // than JSON Schema. Left in deliberately: the Gemini dialect strips it
        // and says so through `onWarning`, which is the behaviour worth seeing.
        additionalProperties: false,
      },
      strict: true,
    },
  },
  // Room for the reasoning the Gemini 3.x models spend before emitting a token.
  max_output_tokens: 512,
};

/** The other half kept in one place: what a correct answer looks like. */
function expectCityFacts(res: HelixResponse): void {
  const parsed = JSON.parse(res.output_text) as Record<string, unknown>;

  expect(Object.keys(parsed).sort()).toEqual([
    'city',
    'country',
    'population_millions',
  ]);
  expect(typeof parsed.city).toBe('string');
  expect(typeof parsed.country).toBe('string');
  expect(typeof parsed.population_millions).toBe('number');
}

describe.skipIf(NO_OPENAI_KEY)(
  'openai — structured output (needs HELIX_OPENAI_API_KEY)',
  () => {
    const { helix, warnings } = openaiProbe();

    it(
      'returns structured output',
      async () => {
        const res = await helix.responses.create({
          ...STRUCTURED,
          model: OPENAI_MODEL,
        });

        console.log('------------- openai / structured -------------');
        console.log(res.output_text);
        console.log('warnings:', warnings);
        console.log('----------------------------------------------');

        expectCityFacts(res);
        // OpenAI expresses every part of this natively, so nothing is lost.
        expect(warnings).toEqual([]);
      },
      TIMEOUT_MS,
    );
  },
);

describe.skipIf(NO_GEMINI_KEY)(
  'gemini — structured output (needs HELIX_GEMINI_API_KEY)',
  () => {
    const { helix, warnings } = geminiProbe();

    it(
      'returns structured output',
      async () => {
        const res = await helix.responses.create({
          ...STRUCTURED,
          model: GEMINI_MODEL,
        });

        console.log('------------- gemini / structured -------------');
        console.log(res.output_text);
        console.log('warnings:', warnings);
        console.log('----------------------------------------------');

        // Same object out of a completely different wire format.
        expectCityFacts(res);

        // And the interesting half: what could not survive the trip. Gemini has
        // no name for a schema, no strict flag, and rejects `additionalProperties`
        // outright — so all three are reported rather than silently dropped.
        expect(warnings.map((w) => w.param)).toEqual(
          expect.arrayContaining([
            'text.format.name',
            'text.format.strict',
            'schema',
          ]),
        );
      },
      TIMEOUT_MS,
    );
  },
);
