import { describe, it, expect } from 'vitest';
import { Helix, OpenAITransport } from '@axium-lab/helix';

/**
 * The scratchpad tier: a real call against a real provider, on demand.
 *
 * Unlike the other three tiers this one proves nothing and asserts almost
 * nothing — it exists to be edited. Change the model, add a tool, print the raw
 * payload, and run it again.
 *
 * **It never runs as part of `npm test`.** It is opt-in twice over: the
 * `HELIX_MANUAL` flag that `npm run test:manual` sets, and a key. Either missing
 * and the whole file skips, so a stray `vitest run` cannot spend money.
 *
 *   npm run test:manual
 *
 * Put the key in `.env.test.local` (git-ignored, loaded automatically):
 *
 *   OPENAI_API_KEY=sk-proj-…
 *
 * `HELIX_OPENAI_API_KEY` — the name the integration tier uses — works too, so
 * one entry serves both.
 *
 * The import above is the published specifier rather than a relative path, so
 * anything here can be pasted straight out of the docs or into a consumer
 * project. `vitest.config.ts` aliases it to `src/`, which means this runs
 * against the working tree, not against a stale `dist/`.
 */

const API_KEY =
  process.env.OPENAI_API_KEY ?? process.env.HELIX_OPENAI_API_KEY ?? '';

const ENABLED = process.env.HELIX_MANUAL === '1';
const TIMEOUT_MS = 60_000;

describe.skipIf(!ENABLED || API_KEY === '')('manual — OpenAI, live', () => {
  const helix = new Helix({
    transport: new OpenAITransport({ apiKey: API_KEY }),
  });

  it(
    'completes a generation',
    async () => {
      const res = await helix.responses.create({
        model: 'gpt-4o-mini',
        instructions: 'Be concise.',
        input: [
          { role: 'user', content: [{ type: 'input_text', text: 'Hello.' }] },
        ],
      });

      console.log('\n' + res.output_text + '\n');
      console.log({
        id: res.id,
        model: res.model,
        status: res.status,
        finish_reason: res.finish_reason,
        usage: res.usage,
      });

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
        model: 'gpt-4o-mini',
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
});

describe('manual tier', () => {
  it('says why it was skipped, if it was', () => {
    // A fully skipped tier looks identical to a passing one in the reporter, so
    // it says so out loud — the same reasoning as the integration tier.
    if (!ENABLED) {
      console.warn(
        '\n  ⚠ Manual tier skipped: run it with `npm run test:manual`.\n',
      );
    } else if (API_KEY === '') {
      console.warn(
        '\n  ⚠ Manual tier skipped: no key. Put OPENAI_API_KEY in ' +
          '.env.test.local (git-ignored).\n',
      );
    }
    expect(true).toBe(true);
  });
});
