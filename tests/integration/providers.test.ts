import { describe, it, expect } from 'vitest';
import { Helix } from '../../src/sdk/index.js';
import { OpenAITransport, GeminiTransport } from '../../src/transports/index.js';
import type { HelixRequest } from '../../src/core/index.js';

/**
 * Against real providers.
 *
 * **These cost money and self-skip when their credentials are absent**, which is
 * why they live apart from the mock tier: CI runs `test:unit` and `test:mock`
 * unconditionally, and this one only where keys are configured.
 *
 * Put keys in `.env.test.local` (git-ignored), never in `.env.test`.
 *
 * The mock tier already covers wire shapes and error mapping. What only a real
 * provider can tell us is whether our requests are *accepted* — a field name the
 * mock is lenient about, a parameter combination it never validates. So these stay
 * deliberately small: one cheap call each, minimal output tokens.
 */

const OPENAI_KEY = process.env.HELIX_OPENAI_API_KEY ?? '';
const GEMINI_KEY = process.env.HELIX_GEMINI_API_KEY ?? '';

/**
 * Small, cheap, and enough to prove the request was understood.
 *
 * `max_output_tokens` is generous for a one-word answer on purpose: the current
 * Gemini models reason before they speak, and the budget covers that too. At 16
 * the whole allowance went on thinking and the call came back `MAX_TOKENS` with
 * an empty output — a green request that looks like a broken decoder.
 */
const PROMPT: Omit<HelixRequest, 'model'> = {
  instructions: 'Answer with exactly one word.',
  input: [
    { role: 'user', content: [{ type: 'input_text', text: 'Say: pong' }] },
  ],
  max_output_tokens: 256,
  temperature: 0,
};

const TIMEOUT_MS = 60_000;

describe.skipIf(OPENAI_KEY === '')('OpenAI, live', () => {
  const helix = new Helix({
    transport: new OpenAITransport({ apiKey: OPENAI_KEY }),
  });

  it(
    'accepts our request and returns a decodable response',
    async () => {
      const res = await helix.responses.create({
        ...PROMPT,
        model: 'gpt-4o-mini',
      });

      expect(res.status).toBe('completed');
      expect(res.output_text.length).toBeGreaterThan(0);
      expect(res.usage.input_tokens).toBeGreaterThan(0);
      expect(res.usage.output_tokens).toBeGreaterThan(0);
      // Real ids, unlike the mock's fixed ones.
      expect(res.id).toMatch(/^chatcmpl-/);
      expect(res.finish_reason).toBeTruthy();
    },
    TIMEOUT_MS,
  );

  it(
    'reports connectivity',
    async () => {
      await expect(helix.test.connection()).resolves.toBe(true);
    },
    TIMEOUT_MS,
  );
});

describe.skipIf(GEMINI_KEY === '')('Gemini, live', () => {
  const helix = new Helix({
    transport: new GeminiTransport({ apiKey: GEMINI_KEY }),
  });

  it(
    'accepts our request and returns a decodable response',
    async () => {
      const res = await helix.responses.create({
        ...PROMPT,
        model: 'gemini-3.6-flash',
      });

      expect(res.status).toBe('completed');
      expect(res.output_text.length).toBeGreaterThan(0);
      expect(res.usage.total_tokens).toBeGreaterThan(0);
      // Still null against a real provider — Gemini genuinely sends no timestamp.
      expect(res.created_at).toBeNull();
    },
    TIMEOUT_MS,
  );

  it(
    'accepts a request translated from OpenAI',
    async () => {
      // The claim the mock cannot settle: that a translated body is not merely
      // well-formed but *valid*. A stripped schema key or a mis-nested field is a
      // 400 here and a 200 against a lenient mock.
      const { openaiDialect, geminiDialect } = await import(
        '../../src/dialects/index.js'
      );

      const decoded = openaiDialect.decodeRequest({
        method: 'POST',
        path: '/v1/chat/completions',
        body: {
          model: 'gemini-3.6-flash',
          messages: [
            { role: 'system', content: 'Answer with exactly one word.' },
            { role: 'user', content: 'Say: pong' },
          ],
          max_tokens: 16,
          tools: [
            {
              type: 'function',
              function: {
                name: 'noop',
                description: 'Does nothing.',
                parameters: {
                  type: 'object',
                  properties: { x: { type: 'string' } },
                  // The key Gemini rejects, and OpenAI's own docs recommend.
                  additionalProperties: false,
                },
              },
            },
          ],
        },
      });

      const { wire, warnings } = geminiDialect.encodeRequest(decoded);
      expect(warnings.map((w) => w.param)).toContain('schema');

      const upstream = await new GeminiTransport({ apiKey: GEMINI_KEY }).send(
        wire,
      );
      expect(upstream.status).toBe(200);
    },
    TIMEOUT_MS,
  );
});

describe('integration tier', () => {
  it('reports which providers are configured', () => {
    // Not an assertion, a signal: a fully skipped tier looks identical to a passing
    // one in CI output, so it says so out loud.
    const configured = [
      OPENAI_KEY !== '' ? 'openai' : null,
      GEMINI_KEY !== '' ? 'gemini' : null,
    ].filter(Boolean);

    if (configured.length === 0) {
      console.warn(
        '\n  ⚠ No live provider credentials found; every integration test was ' +
          'skipped. Set HELIX_OPENAI_API_KEY / HELIX_GEMINI_API_KEY in ' +
          '.env.test.local to run them.\n',
      );
    }
    expect(configured.length).toBeGreaterThanOrEqual(0);
  });
});
