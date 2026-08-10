import { describe, it, expect } from 'vitest';
import { Helix } from '../../src/sdk/index.js';
import { GeminiTransport } from '../../src/transports/index.js';
import { isHelixError } from '../../src/core/index.js';
import type { HelixRequest, HelixWarning } from '../../src/core/index.js';
import { MOCK, SKIP_MOCK, NETWORK_TIMEOUT_MS } from '../helpers/mock-server.js';

/**
 * The Interactions surface against a real HTTP server.
 *
 * llm-mock serves `/gemini/v1beta/interactions` including the lifecycle verbs, so
 * this tier answers the question the unit fixtures cannot: **does the surface
 * selection actually reach a different endpoint, and does the reply come back
 * readable?**
 *
 * Note what makes this tier possible at all: Interactions is opt-in through
 * `encodeOptions.surface`, so the same transport and the same dialect serve both
 * surfaces and nothing had to be mocked.
 */

describe.skipIf(SKIP_MOCK)('interactions against llm-mock', () => {
  const PROMPT: HelixRequest = {
    model: 'gemini-3.6-flash',
    instructions: 'Be concise.',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Say hello.' }] },
    ],
    max_output_tokens: 64,
  };

  /** Collects warnings, since encoding losses arrive through the callback. */
  function probe(): { helix: Helix; warnings: HelixWarning[] } {
    const warnings: HelixWarning[] = [];
    return {
      helix: new Helix({
        transport: new GeminiTransport({
          apiKey: MOCK.apiKey,
          baseUrl: MOCK.geminiBaseUrl,
        }),
        encodeOptions: { surface: 'gemini.interactions' },
        onWarning: (w) => warnings.push(...w),
      }),
      warnings,
    };
  }

  /** The same transport with no surface override — the default path. */
  const generateHelix = () =>
    new Helix({
      transport: new GeminiTransport({
        apiKey: MOCK.apiKey,
        baseUrl: MOCK.geminiBaseUrl,
      }),
    });

  it(
    'completes a generation end to end',
    async () => {
      const res = await probe().helix.responses.create(PROMPT);

      expect(res.object).toBe('response');
      expect(res.status).toBe('completed');
      expect(res.finish_reason).toBe('end_turn');
      // The mock echoes the prompt, which proves the request arrived intact.
      expect(res.output_text).toContain('Say hello.');
      // Both present on this surface, unlike generateContent.
      expect(res.id).toMatch(/^v1_/);
      expect(res.created_at).toBeTypeOf('number');
      expect(res.usage.total_tokens).toBeGreaterThan(0);
      expect(res.metadata.provider).toBe('gemini');
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'reaches a different endpoint than the default surface',
    async () => {
      // Same transport, same dialect, same params — only the surface differs, and
      // the two replies have to be structurally different to prove it.
      const [interactions, generate] = await Promise.all([
        probe().helix.responses.create(PROMPT),
        generateHelix().responses.create(PROMPT),
      ]);

      // generateContent sends no timestamp anywhere; Interactions always does.
      expect(interactions.created_at).toBeTypeOf('number');
      expect(generate.created_at).toBeNull();
      expect(interactions.id).toMatch(/^v1_/);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'warns that the sampling controls do not exist here',
    async () => {
      const { helix, warnings } = probe();
      await helix.responses.create({ ...PROMPT, temperature: 0.5, top_p: 0.9 });

      expect(warnings.map((w) => w.param).sort()).toEqual(['temperature', 'top_p']);
      expect(warnings.every((w) => w.code === 'unsupported_param')).toBe(true);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'streams with stream:true in the body rather than a second verb',
    async () => {
      const { helix } = probe();
      const types: string[] = [];
      let text = '';

      for await (const event of helix.responses.stream(PROMPT)) {
        types.push(event.type);
        if (event.type === 'content.delta' && event.delta.type === 'text') {
          text += event.delta.text;
        }
      }

      expect(types[0]).toBe('response.start');
      expect(types.at(-1)).toBe('response.done');
      expect(types).toContain('content.stop');
      expect(text).toContain('Say hello.');
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'accumulates the stream into the same answer as the blocking call',
    async () => {
      const { helix } = probe();
      const [blocking, streamed] = await Promise.all([
        helix.responses.create(PROMPT),
        (async () => {
          let done;
          for await (const event of helix.responses.stream(PROMPT)) {
            if (event.type === 'response.done') done = event.response;
          }
          return done;
        })(),
      ]);

      expect(streamed?.output_text).toBe(blocking.output_text);
      expect(streamed?.status).toBe(blocking.status);
      expect(streamed?.finish_reason).toBe(blocking.finish_reason);
    },
    NETWORK_TIMEOUT_MS,
  );

  describe('lifecycle', () => {
    it(
      'fetches a stored response by id',
      async () => {
        const { helix } = probe();
        const created = await helix.responses.create({ ...PROMPT, store: true });
        const fetched = await helix.responses.get(created.id);

        expect(fetched.id).toBe(created.id);
        expect(fetched.object).toBe('response');
        expect(fetched.status).toBe('completed');
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'cancels and gets the resource back in its cancelled state',
      async () => {
        const { helix } = probe();
        const created = await helix.responses.create({
          ...PROMPT,
          background: true,
        });
        const cancelled = await helix.responses.cancel(created.id);

        expect(cancelled.id).toBe(created.id);
        // The IR collapses `cancelled` into `failed` — see HelixResponseStatus.
        expect(cancelled.status).toBe('failed');
        expect(cancelled.finish_reason).toBe('error');
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'deletes a stored response, taking the id from the request',
      async () => {
        // The response body is empty, so the id can only come from the request.
        const { helix } = probe();
        const created = await helix.responses.create({ ...PROMPT, store: true });
        const deleted = await helix.responses.delete(created.id);

        expect(deleted).toEqual({ id: created.id, deleted: true });
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'refuses a lifecycle call on the stateless surface',
      async () => {
        // Named as a mistake rather than sent to a URL that was never built.
        try {
          await generateHelix().responses.get('v1_whatever');
          expect.unreachable('should have thrown');
        } catch (err) {
          expect(isHelixError(err) && err.category).toBe('invalid_request');
          expect(isHelixError(err) && err.message).toContain('Interactions');
        }
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  it(
    'reports a rejected key in the dialect error shape',
    async () => {
      const helix = new Helix({
        transport: new GeminiTransport({
          apiKey: MOCK.invalidApiKey,
          baseUrl: MOCK.geminiBaseUrl,
        }),
        encodeOptions: { surface: 'gemini.interactions' },
      });

      try {
        await helix.responses.create(PROMPT);
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        expect(isHelixError(err) && err.provider).toBe('gemini');
      }
    },
    NETWORK_TIMEOUT_MS,
  );
});
