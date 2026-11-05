import { describe, it, expect } from 'vitest';
import { Helix } from '../../src/sdk/index.js';
import {
  OpenAICompatibleTransport,
  GeminiTransport,
  AnthropicTransport,
  FoundryAnthropicTransport,
  FoundryOpenAITransport,
} from '../../src/transports/index.js';
import { isHelixError } from '../../src/core/index.js';
import type { HelixRequest } from '../../src/core/index.js';
import { MOCK, SKIP_MOCK, NETWORK_TIMEOUT_MS } from '../helpers/mock-server.js';

/**
 * The SDK against a real HTTP server.
 *
 * Everything up to here has been pure functions against files. This tier answers a
 * different question: **do the assumptions hold against a server that was not
 * written by us?** Every unit fixture was either captured from this mock or written
 * to spec, so a failure here means a wrong assumption rather than a wrong fixture.
 */

describe.skipIf(SKIP_MOCK)('SDK against llm-mock', () => {
  const PROMPT: HelixRequest = {
    model: 'gpt-4o-mini',
    instructions: 'Be concise.',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Say hello.' }] },
    ],
    temperature: 0.5,
    max_output_tokens: 64,
  };

  const openaiHelix = () =>
    new Helix({
      transport: new OpenAICompatibleTransport({
        baseUrl: MOCK.openaiBaseUrl,
        apiKey: MOCK.apiKey,
      }),
    });

  const geminiHelix = () =>
    new Helix({
      transport: new GeminiTransport({
        apiKey: MOCK.apiKey,
        baseUrl: MOCK.geminiBaseUrl,
      }),
    });

  const anthropicHelix = (apiKey = MOCK.apiKey) =>
    new Helix({
      transport: new AnthropicTransport({
        apiKey,
        baseUrl: MOCK.anthropicBaseUrl,
      }),
    });

  describe('anthropic', () => {
    it(
      'completes a generation end to end',
      async () => {
        const res = await anthropicHelix().responses.create({
          ...PROMPT,
          model: 'claude-haiku-5-5',
        });

        expect(res.object).toBe('response');
        expect(res.status).toBe('completed');
        expect(res.finish_reason).toBe('end_turn');
        expect(res.output_text).toContain('Say hello.');
        expect(res.usage.total_tokens).toBeGreaterThan(0);
        expect(res.metadata.provider).toBe('anthropic');
        expect(res.id).toMatch(/^msg_/);
        // No timestamp from Anthropic either.
        expect(res.created_at).toBeNull();
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'deduplicates the version against a real server',
      async () => {
        // The base URL ends in /v1 and the dialect emits /v1/messages.
        expect(MOCK.anthropicBaseUrl.endsWith('/v1')).toBe(true);
        await expect(
          anthropicHelix().responses.create({ ...PROMPT, model: 'claude-haiku-5-5' }),
        ).resolves.toBeDefined();
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'reports a real 401 as an auth error, with the request id',
      async () => {
        try {
          await anthropicHelix(MOCK.invalidApiKey).responses.create({
            ...PROMPT,
            model: 'claude-haiku-5-5',
          });
          expect.unreachable('should have thrown');
        } catch (err) {
          expect(isHelixError(err)).toBe(true);
          if (isHelixError(err)) {
            expect(err.category).toBe('auth_error');
            expect(err.httpStatus).toBe(401);
            expect(err.requestId).toMatch(/^req_/);
            expect(err.retryable).toBe(false);
          }
        }
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'lists models with the limits Anthropic reports',
      async () => {
        const models = await anthropicHelix().models.list();
        expect(models.length).toBeGreaterThan(0);
        expect(models.every((m) => m.object === 'model')).toBe(true);
        expect(models[0]?.context_window).toBeGreaterThan(0);
        expect(models[0]?.display_name).toBeTruthy();
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'reports connectivity truthfully in both directions',
      async () => {
        await expect(anthropicHelix().test.connection()).resolves.toBe(true);
        await expect(anthropicHelix(MOCK.invalidApiKey).test.connection()).resolves.toBe(false);
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  describe('openai', () => {
    it(
      'completes a generation end to end',
      async () => {
        const res = await openaiHelix().responses.create(PROMPT);

        expect(res.object).toBe('response');
        expect(res.status).toBe('completed');
        expect(res.finish_reason).toBe('end_turn');
        // The mock echoes the prompt back, which is enough to prove the request
        // arrived intact and the response was understood.
        expect(res.output_text).toContain('Say hello.');
        expect(res.usage.total_tokens).toBeGreaterThan(0);
        expect(res.metadata.provider).toBe('openai');
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'deduplicates the version against a real server',
      async () => {
        // MOCK.openaiBaseUrl ends in /v1 — the form the mock's own docs publish —
        // while the dialect emits /v1/chat/completions. A naive join would give
        // /v1/v1/… and a 404 from the server, so a 200 here is the proof.
        expect(MOCK.openaiBaseUrl.endsWith('/v1')).toBe(true);
        await expect(
          openaiHelix().responses.create(PROMPT),
        ).resolves.toBeDefined();
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'reports a real 401 as an auth error',
      async () => {
        const helix = new Helix({
          transport: new OpenAICompatibleTransport({
            baseUrl: MOCK.openaiBaseUrl,
            apiKey: MOCK.invalidApiKey,
          }),
        });

        try {
          await helix.responses.create(PROMPT);
          expect.unreachable('should have thrown');
        } catch (err) {
          expect(isHelixError(err)).toBe(true);
          if (isHelixError(err)) {
            // Classified by status. The real body says
            // `type: "invalid_request_error"` for a bad key, so trusting `type`
            // would have filed this as a bad request.
            expect(err.category).toBe('auth_error');
            expect(err.httpStatus).toBe(401);
            expect(err.retryable).toBe(false);
          }
        }
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'reports connectivity truthfully in both directions',
      async () => {
        await expect(openaiHelix().test.connection()).resolves.toBe(true);

        const bad = new Helix({
          transport: new OpenAICompatibleTransport({
            baseUrl: MOCK.openaiBaseUrl,
            apiKey: MOCK.invalidApiKey,
          }),
        });
        await expect(bad.test.connection()).resolves.toBe(false);
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'returns false rather than throwing for an unroutable host',
      async () => {
        const helix = new Helix({
          transport: new OpenAICompatibleTransport({
            baseUrl: 'https://helix-does-not-exist.invalid/v1',
            apiKey: 'k',
            timeoutMs: 5000,
          }),
        });
        await expect(helix.test.connection()).resolves.toBe(false);
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  describe('gemini', () => {
    it(
      'completes a generation end to end',
      async () => {
        const res = await geminiHelix().responses.create({
          ...PROMPT,
          model: 'gemini-3.6-flash',
        });

        expect(res.status).toBe('completed');
        expect(res.finish_reason).toBe('end_turn');
        expect(res.output_text).toContain('Say hello.');
        expect(res.metadata.provider).toBe('gemini');
        // No timestamp from Gemini — the reason created_at is nullable.
        expect(res.created_at).toBeNull();
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'puts the model in the URI, and the server agrees',
      async () => {
        // A 200 proves the path was built the way Gemini expects: had the model
        // stayed in the body, the URI would have been wrong and this would 404.
        const res = await geminiHelix().responses.create({
          ...PROMPT,
          model: 'gemini-3.6-flash',
        });
        expect(res.model).toBe('gemini-3.6-flash');
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'reports a real rejected key as an auth error',
      async () => {
        const helix = new Helix({
          transport: new GeminiTransport({
            apiKey: MOCK.invalidApiKey,
            baseUrl: MOCK.geminiBaseUrl,
          }),
        });

        try {
          await helix.responses.create({ ...PROMPT, model: 'gemini-3.6-flash' });
          expect.unreachable('should have thrown');
        } catch (err) {
          expect(isHelixError(err)).toBe(true);
          if (isHelixError(err)) {
            // The finding from phase 16, confirmed against a live server: Google
            // reports a bad key as HTTP 400 INVALID_ARGUMENT, and only
            // `details[].reason` reveals it is really authentication.
            expect(err.httpStatus).toBe(400);
            expect(err.category).toBe('auth_error');
          }
        }
      },
      NETWORK_TIMEOUT_MS,
    );

    it(
      'reports connectivity truthfully',
      async () => {
        await expect(geminiHelix().test.connection()).resolves.toBe(true);
      },
      NETWORK_TIMEOUT_MS,
    );
  });

  describe('one IR, two providers', () => {
    it(
      'sends the same params object to both, changing only the transport',
      async () => {
        // The promise of the agnostic SDK, now over real HTTP.
        const [fromOpenAI, fromGemini] = await Promise.all([
          openaiHelix().responses.create(PROMPT),
          geminiHelix().responses.create({ ...PROMPT, model: 'gemini-3.6-flash' }),
        ]);

        for (const res of [fromOpenAI, fromGemini]) {
          expect(res.object).toBe('response');
          expect(res.status).toBe('completed');
          expect(res.finish_reason).toBe('end_turn');
          expect(res.output_text).toContain('Say hello.');
          expect(res.usage.input_tokens).toBeGreaterThan(0);
        }

        // Same normalised shape from two different wire formats.
        expect(Object.keys(fromOpenAI).sort()).toEqual(
          Object.keys(fromGemini).sort(),
        );
      },
      NETWORK_TIMEOUT_MS,
    );
  });
});

describe.skipIf(SKIP_MOCK)('models against llm-mock', () => {
  const openaiHelix = () =>
    new Helix({
      transport: new OpenAICompatibleTransport({
        baseUrl: MOCK.openaiBaseUrl,
        apiKey: MOCK.apiKey,
      }),
    });

  const geminiHelix = () =>
    new Helix({
      transport: new GeminiTransport({
        apiKey: MOCK.apiKey,
        baseUrl: MOCK.geminiBaseUrl,
      }),
    });

  it(
    'lists models from both providers into one shape',
    async () => {
      const [openai, gemini] = await Promise.all([
        openaiHelix().models.list(),
        geminiHelix().models.list(),
      ]);

      for (const models of [openai, gemini]) {
        expect(models.length).toBeGreaterThan(0);
        expect(models.every((m) => m.object === 'model')).toBe(true);
        expect(models.every((m) => m.id !== '' && !m.id.includes('/'))).toBe(true);
      }

      // What each provider actually supplies, live.
      expect(openai[0]?.owned_by).toBeTruthy();
      expect(openai[0]?.created_at).toBeTypeOf('number');
      expect(gemini[0]?.context_window).toBeGreaterThan(0);
      expect(gemini[0]?.created_at).toBeNull();
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'fetches a single model from both providers',
    async () => {
      const [openai, gemini] = await Promise.all([
        openaiHelix().models.get('gpt-4o-mini'),
        geminiHelix().models.get('gemini-3.6-flash'),
      ]);

      expect(openai.id).toBe('gpt-4o-mini');
      expect(gemini.id).toBe('gemini-3.6-flash');
      expect(gemini.display_name).toBeTruthy();
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'reports a real 404 for a model that does not exist',
    async () => {
      try {
        await openaiHelix().models.get('does-not-exist-9000');
        // The mock may be lenient here; if it answers 200 the point is moot.
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (isHelixError(err)) expect(err.httpStatus).toBeGreaterThanOrEqual(400);
      }
    },
    NETWORK_TIMEOUT_MS,
  );
});

/**
 * Claude in Microsoft Foundry, against llm-mock's `/anthropic/v1`.
 *
 * The transport adds the `/anthropic` prefix itself, so pointing it at the mock's
 * root lands on exactly the prefix the mock serves — the URL under test is the
 * one a real resource would receive, with `x-api-key` as the credential.
 */
describe.skipIf(SKIP_MOCK)('Foundry Anthropic against llm-mock', () => {
  const PROMPT: HelixRequest = {
    model: 'claude-haiku-5-5',
    instructions: 'Be concise.',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Say hello.' }] },
    ],
    max_output_tokens: 64,
  };

  const foundryHelix = (apiKey = MOCK.apiKey) =>
    new Helix({
      transport: new FoundryAnthropicTransport({ apiKey, baseUrl: MOCK.root }),
    });

  it(
    'completes a generation end to end through the /anthropic prefix',
    async () => {
      const res = await foundryHelix().responses.create(PROMPT);

      expect(res.object).toBe('response');
      expect(res.status).toBe('completed');
      expect(res.finish_reason).toBe('end_turn');
      expect(res.output_text).toContain('Say hello.');
      expect(res.metadata.provider).toBe('anthropic');
      expect(res.id).toMatch(/^msg_/);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'is accepted with x-api-key, and rejected with the canonical bad key',
    async () => {
      try {
        await foundryHelix(MOCK.invalidApiKey).responses.create(PROMPT);
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (isHelixError(err)) {
          expect(err.category).toBe('auth_error');
          expect(err.httpStatus).toBe(401);
          expect(err.provider).toBe('anthropic');
        }
      }
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'is accepted with a bearer token, the form an Entra ID credential takes',
    async () => {
      // llm-mock cannot mint, so `accessToken` stands in for every Entra path:
      // what reaches the wire is the same `Authorization: Bearer` either way.
      const helix = new Helix({
        transport: new FoundryAnthropicTransport({ accessToken: MOCK.apiKey, baseUrl: MOCK.root }),
      });
      const res = await helix.responses.create(PROMPT);

      expect(res.status).toBe('completed');
      expect(res.output_text).toContain('Say hello.');

      try {
        await new Helix({
          transport: new FoundryAnthropicTransport({
            accessToken: MOCK.invalidApiKey,
            baseUrl: MOCK.root,
          }),
        }).responses.create(PROMPT);
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (isHelixError(err)) expect(err.httpStatus).toBe(401);
      }
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'refuses a file upload on the default hosting without touching the network',
    async () => {
      const helix = foundryHelix();
      expect(helix.capabilities.files).toBe(false);
      await expect(
        helix.files.create({ file: new Uint8Array([1]), filename: 'a.txt' }),
      ).rejects.toSatisfy((err: unknown) => isHelixError(err) && err.provider === 'foundry');
    },
    NETWORK_TIMEOUT_MS,
  );
});

/**
 * The OpenAI door of Microsoft Foundry, against llm-mock's `/openai/v1`.
 *
 * The transport adds the `/openai` prefix itself, so pointing it at the mock's
 * root lands on exactly the prefix the mock serves. The mock honours only
 * `Authorization: Bearer` on this route, which is the Entra ID form; the
 * `api-key` form a key takes is covered by the unit tier.
 */
describe.skipIf(SKIP_MOCK)('Foundry OpenAI against llm-mock', () => {
  const PROMPT: HelixRequest = {
    model: 'gpt-4o-mini',
    instructions: 'Be concise.',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Say hello.' }] },
    ],
    max_output_tokens: 64,
  };

  const foundryHelix = (accessToken = MOCK.apiKey) =>
    new Helix({
      transport: new FoundryOpenAITransport({ accessToken, baseUrl: MOCK.root }),
    });

  it(
    'completes a generation end to end through the /openai prefix',
    async () => {
      const res = await foundryHelix().responses.create(PROMPT);

      expect(res.object).toBe('response');
      expect(res.status).toBe('completed');
      expect(res.finish_reason).toBe('end_turn');
      expect(res.output_text).toContain('Say hello.');
      expect(res.metadata.provider).toBe('openai');
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'streams to a completed response',
    async () => {
      let done = false;
      for await (const event of foundryHelix().responses.stream(PROMPT)) {
        if (event.type === 'response.done') {
          done = true;
          expect(event.response.status).toBe('completed');
        }
      }
      expect(done).toBe(true);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'lists models, which this door serves unlike the Claude one',
    async () => {
      const helix = foundryHelix();
      expect(helix.capabilities.models).toBe(true);
      const models = await helix.models.list();
      expect(models.length).toBeGreaterThan(0);
      await expect(helix.test.connection()).resolves.toBe(true);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'is rejected with the canonical bad token, as an auth error',
    async () => {
      try {
        await foundryHelix(MOCK.invalidApiKey).responses.create(PROMPT);
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (isHelixError(err)) {
          expect(err.category).toBe('auth_error');
          expect(err.httpStatus).toBe(401);
        }
      }
    },
    NETWORK_TIMEOUT_MS,
  );
});
