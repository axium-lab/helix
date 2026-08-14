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
  geminiInteractionsProbe,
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
 * The wire formats are nothing alike. OpenAI takes `response_format.json_schema`
 * with a name and a `strict` flag; `gemini.generate` takes
 * `generationConfig.responseSchema` plus `responseMimeType: 'application/json'`,
 * has no name for a schema and no strict flag at all; and `gemini.interactions`
 * takes a third shape again, `response_format: { type: 'text', mime_type, schema }`.
 * All three are reached from here.
 *
 * **The Interactions block is not decoration.** This file used to cover only the
 * two above, which is how the surface shipped emitting a `type: 'json'` that
 * Google has no arm for: the request was accepted, the schema ignored, and the
 * model answered in prose. Only a live call catches that — the mock echoes back
 * a 200 for the broken shape and the valid one alike.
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

describe.skipIf(NO_GEMINI_KEY)(
  'gemini — interactions structured output (needs HELIX_GEMINI_API_KEY)',
  () => {
    const { helix, warnings } = geminiInteractionsProbe();

    it(
      'returns structured output',
      async () => {
        const res = await helix.responses.create({
          ...STRUCTURED,
          model: GEMINI_MODEL,
        });

        console.log('--------- gemini / interactions structured ---------');
        console.log(res.output_text);
        console.log('warnings:', warnings);
        console.log('---------------------------------------------------');

        // The assertion that was missing. Prose here instead of JSON is the bug
        // report from Axium, reproduced.
        expectCityFacts(res);

        // The same three losses as the older surface: this one has no schema
        // name and no strict flag either, and takes the same schema subset.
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
