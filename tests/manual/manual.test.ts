import { describe, it, expect } from 'vitest';
import { Helix, OpenAITransport, GeminiTransport } from '@axium-lab/helix';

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
 * Put the keys in `.env.test.local` (git-ignored, loaded automatically):
 *
 *   HELIX_OPENAI_API_KEY=sk-proj-…
 *   HELIX_GEMINI_API_KEY=AIza…
 *
 * Those are the names the integration tier already uses, so one entry serves
 * both tiers. The unprefixed `OPENAI_API_KEY` / `GEMINI_API_KEY` are accepted as
 * a fallback, for pasting a key in without thinking about conventions.
 *
 * **Each provider skips on its own.** Having only one key configured runs that
 * one and skips the other, rather than failing the file.
 *
 * The import above is the published specifier rather than a relative path, so
 * anything here can be pasted straight out of the docs or into a consumer
 * project. `vitest.config.ts` aliases it to `src/`, which means this runs
 * against the working tree, not against a stale `dist/`.
 */

const OPENAI_KEY =
  process.env.OPENAI_API_KEY ?? process.env.HELIX_OPENAI_API_KEY ?? '';
const GEMINI_KEY =
  process.env.GEMINI_API_KEY ?? process.env.HELIX_GEMINI_API_KEY ?? '';

const ENABLED = process.env.HELIX_MANUAL === '1';
const TIMEOUT_MS = 60_000;

describe.skipIf(!ENABLED || OPENAI_KEY === '')('manual — OpenAI, live', () => {
  const helix = new Helix({
    transport: new OpenAITransport({ apiKey: OPENAI_KEY }),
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

/**
 * The same request against Gemini. Deliberately identical except for the
 * transport and the model name — that is the claim the agnostic SDK makes, and
 * this is where you watch it hold or break against a live provider.
 */
describe.skipIf(!ENABLED || GEMINI_KEY === '')('manual — Gemini, live', () => {
  const helix = new Helix({
    transport: new GeminiTransport({ apiKey: GEMINI_KEY }),
  });

  // Whatever your AI Studio project serves. `models.list()` below prints the
  // real catalogue if this one is not enabled for your key.
  //
  // Note that `models.list()` is not a whitelist: Google keeps retired models in
  // the catalogue and then answers `is no longer available` to generateContent.
  // Both `gemini-2.0-flash` and `gemini-2.5-flash` are listed and both 404 for a
  // recent project. `gemini-flash-latest` is the alias that never goes stale, at
  // the cost of not pinning a version.
  const MODEL = 'gemini-3.6-flash';

  it(
    'completes a generation',
    async () => {
      const res = await helix.responses.create({
        model: MODEL,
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
        // Null against a real Gemini too: it genuinely sends no timestamp.
        created_at: res.created_at,
      });

      expect(res.output_text.length).toBeGreaterThan(0);
    },
    TIMEOUT_MS,
  );

  /** Unskip when the model name above is the thing you are unsure about. */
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
        model: MODEL,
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
    } else {
      const missing = [
        OPENAI_KEY === '' ? 'HELIX_OPENAI_API_KEY' : null,
        GEMINI_KEY === '' ? 'HELIX_GEMINI_API_KEY' : null,
      ].filter(Boolean);

      if (missing.length > 0) {
        console.warn(
          `\n  ⚠ Skipped for want of a key: ${missing.join(', ')}. ` +
            'Put it in .env.test.local (git-ignored).\n',
        );
      }
    }
    expect(true).toBe(true);
  });
});
