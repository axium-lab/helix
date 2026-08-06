import { describe, it, expect } from 'vitest';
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
 * The starting point: one plain generation per provider.
 *
 * Copy this file when you want to poke at something else — the imports and the
 * two `describe` blocks are the whole boilerplate.
 *
 *   npm run test:manual                       # every file in the tier
 *   npm run test:manual -- example            # only this one
 */

describe.skipIf(NO_OPENAI_KEY)(
  'openai — generation (needs HELIX_OPENAI_API_KEY)',
  () => {
    const { helix } = openaiProbe();

    it(
      'completes a generation',
      async () => {
        const res = await helix.responses.create({
          model: OPENAI_MODEL,
          instructions: 'Be concise.',
          input: [
            { role: 'user', content: [{ type: 'input_text', text: 'Hello.' }] },
          ],
        });

        console.log('-------------');
        console.log(res);
        console.log('-------------');

        expect(res.output_text.length).toBeGreaterThan(0);
      },
      TIMEOUT_MS,
    );

    /**
     * The same request, delivered as it is generated. Skipped by default: unskip
     * (`it.skip` → `it`) when that is what you are poking at.
     */
    it.skip(
      'streams a generation',
      async () => {
        for await (const event of helix.responses.stream({
          model: OPENAI_MODEL,
          instructions: 'Be concise.',
          input: [
            { role: 'user', content: [{ type: 'input_text', text: 'Hello.' }] },
          ],
        })) {
          if (event.type === 'content.delta' && event.delta.type === 'text') {
            process.stdout.write(event.delta.text);
          }
          if (event.type === 'response.done') {
            console.log('\n', event.response.usage);
          }
        }
      },
      TIMEOUT_MS,
    );
  },
);

/**
 * The same request against Gemini. Deliberately identical except for the
 * transport and the model name — that is the claim the agnostic SDK makes, and
 * this is where you watch it hold or break against a live provider.
 */
describe.skipIf(NO_GEMINI_KEY)(
  'gemini — generation (needs HELIX_GEMINI_API_KEY)',
  () => {
    const { helix } = geminiProbe();

    it(
      'completes a generation',
      async () => {
        const res = await helix.responses.create({
          model: GEMINI_MODEL,
          instructions: 'Be concise.',
          input: [
            { role: 'user', content: [{ type: 'input_text', text: 'Hello.' }] },
          ],
        });

        console.log('-------------');
        console.log(res);
        console.log('-------------');

        expect(res.output_text.length).toBeGreaterThan(0);
      },
      TIMEOUT_MS,
    );

    /** Unskip when the model name in `shared.ts` is what you are unsure about. */
    it.skip(
      'lists the models this key can reach',
      async () => {
        const models = await helix.models.list();
        console.log(models.map((m) => m.id));
      },
      TIMEOUT_MS,
    );

    /** Unskip to watch the deltas arrive. */
    it.skip(
      'streams a generation',
      async () => {
        for await (const event of helix.responses.stream({
          model: GEMINI_MODEL,
          instructions: 'Be concise.',
          input: [
            { role: 'user', content: [{ type: 'input_text', text: 'Hello.' }] },
          ],
        })) {
          if (event.type === 'content.delta' && event.delta.type === 'text') {
            process.stdout.write(event.delta.text);
          }
          if (event.type === 'response.done') {
            console.log('\n', event.response.usage);
          }
        }
      },
      TIMEOUT_MS,
    );
  },
);
