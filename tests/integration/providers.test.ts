import { describe, it, expect } from 'vitest';
import { Helix } from '../../src/sdk/index.js';
import {
  OpenAITransport,
  GeminiTransport,
  GeminiEnterpriseTransport,
  AnthropicTransport,
  FoundryAnthropicTransport,
  FoundryOpenAITransport,
  VertexAnthropicTransport,
} from '../../src/transports/index.js';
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
const ANTHROPIC_KEY = process.env.HELIX_ANTHROPIC_API_KEY ?? '';
const FOUNDRY_KEY = process.env.HELIX_FOUNDRY_API_KEY ?? '';
/**
 * The Entra ID alternatives to the key: a token already minted (`az account
 * get-access-token --scope https://ai.azure.com/.default`), or a service
 * principal to mint one from. The suite runs with whichever is set.
 */
const FOUNDRY_ACCESS_TOKEN = process.env.HELIX_FOUNDRY_ACCESS_TOKEN ?? '';
const FOUNDRY_TENANT_ID = process.env.HELIX_FOUNDRY_TENANT_ID ?? '';
const FOUNDRY_CLIENT_ID = process.env.HELIX_FOUNDRY_CLIENT_ID ?? '';
const FOUNDRY_CLIENT_SECRET = process.env.HELIX_FOUNDRY_CLIENT_SECRET ?? '';
const FOUNDRY_SERVICE_PRINCIPAL =
  FOUNDRY_TENANT_ID !== '' && FOUNDRY_CLIENT_ID !== '' && FOUNDRY_CLIENT_SECRET !== '';
const FOUNDRY_CREDENTIAL_CONFIGURED =
  FOUNDRY_KEY !== '' || FOUNDRY_ACCESS_TOKEN !== '' || FOUNDRY_SERVICE_PRINCIPAL;
/**
 * Opt-in: Claude on Vertex reuses the Gemini Enterprise project and service
 * account, but only runs when a model is named, because Claude has to be
 * enabled in that project's Model Garden first.
 */
const VERTEX_ANTHROPIC_MODEL = process.env.HELIX_VERTEX_ANTHROPIC_MODEL ?? '';
/** `global` by default: regional endpoints serve Claude Sonnet 4.6 and earlier only. */
const VERTEX_ANTHROPIC_LOCATION = process.env.HELIX_VERTEX_ANTHROPIC_LOCATION ?? 'global';
const FOUNDRY_RESOURCE = process.env.HELIX_FOUNDRY_RESOURCE ?? '';
/** A deployment name, which defaults to the model id in the Foundry portal. */
const FOUNDRY_DEPLOYMENT = process.env.HELIX_FOUNDRY_DEPLOYMENT ?? 'claude-haiku-5-5';
/** Any non-Claude deployment on the same resource, for the `/openai/v1` door. */
const FOUNDRY_OPENAI_DEPLOYMENT = process.env.HELIX_FOUNDRY_OPENAI_DEPLOYMENT ?? 'gpt-4o-mini';
const GEMINI_ENTERPRISE_PROJECT = process.env.HELIX_GEMINI_ENTERPRISE_PROJECT ?? '';
const GEMINI_ENTERPRISE_CREDENTIALS = process.env.HELIX_GEMINI_ENTERPRISE_CREDENTIALS ?? '';
const GEMINI_ENTERPRISE_LOCATION = process.env.HELIX_GEMINI_ENTERPRISE_LOCATION ?? 'us-central1';
/**
 * Overridable, because model availability on Gemini Enterprise is per project **and** per
 * region — a newer id can be in the public catalogue and still 404 for a given
 * project, which is an access fact rather than a routing bug.
 */
const GEMINI_ENTERPRISE_MODEL = process.env.HELIX_GEMINI_ENTERPRISE_MODEL ?? 'gemini-2.5-flash';
/** A writable `gs://bucket/prefix`. Gated apart: writing is a separate grant. */
const GEMINI_ENTERPRISE_BUCKET = process.env.HELIX_GEMINI_ENTERPRISE_BUCKET ?? '';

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

describe.skipIf(ANTHROPIC_KEY === '')('Anthropic, live', () => {
  const helix = new Helix({
    transport: new AnthropicTransport({ apiKey: ANTHROPIC_KEY }),
  });

  /**
   * No `temperature`. Measured 2026-11-02 against `claude-haiku-5-5`: even on
   * API version `2023-06-01`, a non-default value answers
   * `400 "temperature is deprecated for this model"`. That is the model's rule,
   * not a translation defect — the dialect sends what it was given, and a
   * caller targeting a Claude 5.x model must leave the sampling parameters out.
   */
  const { temperature: _temperature, ...PROMPT_NO_SAMPLING } = PROMPT;

  it(
    'accepts our request and returns a decodable response',
    async () => {
      // Haiku: the cheapest current model, and the one-word answer needs little.
      const res = await helix.responses.create({
        ...PROMPT_NO_SAMPLING,
        model: 'claude-haiku-5-5',
      });

      expect(res.status).toBe('completed');
      expect(res.output_text.length).toBeGreaterThan(0);
      expect(res.usage.input_tokens).toBeGreaterThan(0);
      expect(res.usage.output_tokens).toBeGreaterThan(0);
      expect(res.id).toMatch(/^msg_/);
      expect(res.finish_reason).toBe('end_turn');
    },
    TIMEOUT_MS,
  );

  it(
    'streams, and the assembled response matches the non-streaming shape',
    async () => {
      const { eventsToResponse } = await import('../../src/core/index.js');
      const res = await eventsToResponse(
        helix.responses.stream({ ...PROMPT_NO_SAMPLING, model: 'claude-haiku-5-5' }),
        'anthropic',
      );
      expect(res.status).toBe('completed');
      expect(res.output_text.length).toBeGreaterThan(0);
      expect(res.usage.input_tokens).toBeGreaterThan(0);
    },
    TIMEOUT_MS,
  );

  it(
    'accepts a request translated from OpenAI, tools included',
    async () => {
      // The claim the mock cannot settle: that a translated body is *valid*, not
      // merely well-formed — `input_schema` named right, `max_tokens` supplied,
      // the tool_choice shape accepted.
      const { openaiDialect, anthropicDialect } = await import(
        '../../src/dialects/index.js'
      );

      const decoded = openaiDialect.decodeRequest({
        method: 'POST',
        path: '/v1/chat/completions',
        body: {
          model: 'claude-haiku-5-5',
          messages: [
            { role: 'system', content: 'Answer with exactly one word.' },
            { role: 'user', content: 'Say: pong' },
          ],
          max_tokens: 64,
          tools: [
            {
              type: 'function',
              function: {
                name: 'noop',
                description: 'Does nothing.',
                parameters: {
                  type: 'object',
                  properties: { x: { type: 'string' } },
                  additionalProperties: false,
                },
              },
            },
          ],
        },
      });

      const { wire, warnings } = anthropicDialect.encodeRequest(decoded);
      expect(warnings).toEqual([]);

      const upstream = await new AnthropicTransport({ apiKey: ANTHROPIC_KEY }).send(wire);
      expect(upstream.status).toBe(200);
    },
    TIMEOUT_MS,
  );

  it(
    'lists models and reports connectivity',
    async () => {
      const models = await helix.models.list();
      expect(models.some((m) => m.id.startsWith('claude-'))).toBe(true);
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

/**
 * Gemini Enterprise, live.
 *
 * The only place the real OAuth exchange runs. Everything else about Gemini Enterprise is
 * covered against llm-mock, which validates a fixed bearer token and therefore
 * cannot exercise a single line of the JWT flow — so until this block runs, the
 * service-account path is unverified against Google, and `CHANGELOG.md` says so.
 *
 * `HELIX_GEMINI_ENTERPRISE_CREDENTIALS` is the service account JSON, whole, in one variable.
 */
describe.skipIf(GEMINI_ENTERPRISE_PROJECT === '' || GEMINI_ENTERPRISE_CREDENTIALS === '')(
  'Gemini Enterprise, live',
  () => {
    const transport = () =>
      new GeminiEnterpriseTransport({
        projectId: GEMINI_ENTERPRISE_PROJECT,
        location: GEMINI_ENTERPRISE_LOCATION,
        credentials: JSON.parse(GEMINI_ENTERPRISE_CREDENTIALS),
      });

    it(
      'exchanges a service account for a token Google accepts',
      async () => {
        // The claim the mock cannot settle. A JWT can be well-formed, correctly
        // signed and still refused for a wrong `aud`, a wrong scope or a skewed
        // clock — all of which surface here as `invalid_grant` and nowhere else.
        const res = await new Helix({ transport: transport() }).responses.create({
          ...PROMPT,
          model: GEMINI_ENTERPRISE_MODEL,
        });

        expect(res.status).toBe('completed');
        expect(res.output_text.length).toBeGreaterThan(0);
        expect(res.usage.total_tokens).toBeGreaterThan(0);
      },
      TIMEOUT_MS,
    );

    it(
      'reaches the regional publisher-model URL',
      async () => {
        // The second thing only a real service can confirm: that the host, the
        // project/location prefix and the `publishers/google` segment are all
        // right. Any one of them wrong is a 404 the mock would never produce.
        const models = await new Helix({ transport: transport() }).models.list();

        expect(models.length).toBeGreaterThan(0);
        expect(models.every((m) => !m.id.includes('/'))).toBe(true);
      },
      TIMEOUT_MS,
    );

    it(
      'streams from a real Gemini Enterprise endpoint',
      async () => {
        const events = [];
        for await (const event of new Helix({
          transport: transport(),
        }).responses.stream({ ...PROMPT, model: GEMINI_ENTERPRISE_MODEL })) {
          events.push(event);
        }

        const done = events[events.length - 1];
        expect(done?.type).toBe('response.done');
        if (done?.type !== 'response.done') return;
        expect(done.response.output_text.length).toBeGreaterThan(0);
      },
      TIMEOUT_MS,
    );

    it(
      'reports connectivity',
      async () => {
        await expect(
          new Helix({ transport: transport() }).test.connection(),
        ).resolves.toBe(true);
      },
      TIMEOUT_MS,
    );

    /**
     * Files, against real Cloud Storage.
     *
     * Gated separately because it needs a bucket the service account can write
     * to, which is a different grant from calling Gemini Enterprise. The unit tier proves
     * the wiring against a fake; only this proves the Storage client is
     * configured correctly and that a `gs://` id round-trips.
     */
    describe.skipIf(GEMINI_ENTERPRISE_BUCKET === '')('files on Cloud Storage', () => {
      const filesHelix = () =>
        new Helix({
          transport: new GeminiEnterpriseTransport({
            projectId: GEMINI_ENTERPRISE_PROJECT,
            location: GEMINI_ENTERPRISE_LOCATION,
            credentials: JSON.parse(GEMINI_ENTERPRISE_CREDENTIALS),
            bucketUri: GEMINI_ENTERPRISE_BUCKET,
          }),
        });

      it(
        'uploads, reads back and deletes a real object',
        async () => {
          const helix = filesHelix();
          expect(helix.capabilities.files).toBe(true);

          const created = await helix.files.create({
            file: new TextEncoder().encode('helix integration probe'),
            filename: 'helix-probe.txt',
            mime_type: 'text/plain',
          });

          // The id is the gs:// URI, which is what makes it usable as a
          // `file_id` in a generation request with no further translation.
          expect(created.id.startsWith('gs://')).toBe(true);
          expect(created.bytes).toBe(23);
          expect(created.mime_type).toBe('text/plain');

          try {
            const fetched = await helix.files.get(created.id);
            expect(fetched.id).toBe(created.id);
            expect(fetched.bytes).toBe(23);

            const listed = await helix.files.list();
            expect(listed.some((f) => f.id === created.id)).toBe(true);
          } finally {
            // Always clean up, or a failed assertion leaves litter in a real
            // bucket that the next run then counts.
            const deleted = await helix.files.delete(created.id);
            expect(deleted.deleted).toBe(true);
          }
        },
        TIMEOUT_MS,
      );
    });
  },
);

describe('integration tier', () => {
  it('reports which providers are configured', () => {
    // Not an assertion, a signal: a fully skipped tier looks identical to a passing
    // one in CI output, so it says so out loud.
    const configured = [
      OPENAI_KEY !== '' ? 'openai' : null,
      GEMINI_KEY !== '' ? 'gemini' : null,
      GEMINI_ENTERPRISE_PROJECT !== '' && GEMINI_ENTERPRISE_CREDENTIALS !== '' ? 'gemini-enterprise' : null,
    ].filter(Boolean);

    if (configured.length === 0) {
      console.warn(
        '\n  ⚠ No live provider credentials found; every integration test was ' +
          'skipped. Set HELIX_OPENAI_API_KEY / HELIX_GEMINI_API_KEY / ' +
          'HELIX_GEMINI_ENTERPRISE_PROJECT + HELIX_GEMINI_ENTERPRISE_CREDENTIALS in .env.test.local ' +
          'to run them.\n',
      );
    }
    expect(configured.length).toBeGreaterThanOrEqual(0);
  });
});

describe.skipIf(!FOUNDRY_CREDENTIAL_CONFIGURED || FOUNDRY_RESOURCE === '')('Claude in Microsoft Foundry, live', () => {
  // Key first, then a minted token, then a service principal: the one form of
  // credential the environment provides. A key and an Entra credential together
  // would be refused by the constructor, so only one is ever passed.
  const credential = () =>
    FOUNDRY_KEY !== ''
      ? { apiKey: FOUNDRY_KEY }
      : FOUNDRY_ACCESS_TOKEN !== ''
        ? { accessToken: FOUNDRY_ACCESS_TOKEN }
        : {
            credentials: {
              tenantId: FOUNDRY_TENANT_ID,
              clientId: FOUNDRY_CLIENT_ID,
              clientSecret: FOUNDRY_CLIENT_SECRET,
            },
          };

  // Built per test, not per suite: the transport validates `resource` in its
  // constructor, and a skipped suite still runs this callback.
  const foundry = () =>
    new Helix({
      transport: new FoundryAnthropicTransport({ ...credential(), resource: FOUNDRY_RESOURCE }),
    });

  // Same rule as Anthropic proper: Claude 5.x models reject `temperature`.
  const { temperature: _temperature, ...PROMPT_NO_SAMPLING } = PROMPT;

  it(
    'accepts our request and returns a decodable response',
    async () => {
      const res = await foundry().responses.create({
        ...PROMPT_NO_SAMPLING,
        model: FOUNDRY_DEPLOYMENT,
      });

      expect(res.status).toBe('completed');
      expect(res.output_text.length).toBeGreaterThan(0);
      expect(res.usage.input_tokens).toBeGreaterThan(0);
      expect(res.usage.output_tokens).toBeGreaterThan(0);
      expect(res.id).toMatch(/^msg_/);
      expect(res.finish_reason).toBe('end_turn');
    },
    TIMEOUT_MS,
  );

  it(
    'streams to a completed response',
    async () => {
      let done = false;
      for await (const event of foundry().responses.stream({
        ...PROMPT_NO_SAMPLING,
        model: FOUNDRY_DEPLOYMENT,
      })) {
        if (event.type === 'response.done') {
          done = true;
          expect(event.response.status).toBe('completed');
          expect(event.response.output_text.length).toBeGreaterThan(0);
        }
      }
      expect(done).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    'has no Models API, as documented — so connectivity reads false',
    async () => {
      // Microsoft lists the Models API among the features Foundry does not
      // support. If this ever passes, `capabilities.models` can be revisited.
      const helix = foundry();
      expect(helix.capabilities.models).toBe(false);
      await expect(helix.test.connection()).resolves.toBe(false);
    },
    TIMEOUT_MS,
  );
});

describe.skipIf(!FOUNDRY_CREDENTIAL_CONFIGURED || FOUNDRY_RESOURCE === '')('Microsoft Foundry, /openai/v1 door, live', () => {
  // Same credential precedence as the Claude door above; same resource, other door.
  const credential = () =>
    FOUNDRY_KEY !== ''
      ? { apiKey: FOUNDRY_KEY }
      : FOUNDRY_ACCESS_TOKEN !== ''
        ? { accessToken: FOUNDRY_ACCESS_TOKEN }
        : {
            credentials: {
              tenantId: FOUNDRY_TENANT_ID,
              clientId: FOUNDRY_CLIENT_ID,
              clientSecret: FOUNDRY_CLIENT_SECRET,
            },
          };

  const foundry = () =>
    new Helix({
      transport: new FoundryOpenAITransport({ ...credential(), resource: FOUNDRY_RESOURCE }),
    });

  it(
    'accepts our request and returns a decodable response',
    async () => {
      // What only Microsoft can confirm: the `/openai/v1` prefix, no api-version,
      // the deployment taken from the body, and `api-key` on this route.
      const res = await foundry().responses.create({ ...PROMPT, model: FOUNDRY_OPENAI_DEPLOYMENT });

      expect(res.status).toBe('completed');
      expect(res.output_text.length).toBeGreaterThan(0);
      expect(res.usage.input_tokens).toBeGreaterThan(0);
      expect(res.usage.output_tokens).toBeGreaterThan(0);
      expect(res.metadata.provider).toBe('openai');
    },
    TIMEOUT_MS,
  );

  it(
    'streams to a completed response',
    async () => {
      let done = false;
      for await (const event of foundry().responses.stream({
        ...PROMPT,
        model: FOUNDRY_OPENAI_DEPLOYMENT,
      })) {
        if (event.type === 'response.done') {
          done = true;
          expect(event.response.status).toBe('completed');
          expect(event.response.output_text.length).toBeGreaterThan(0);
        }
      }
      expect(done).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    'lists models through /openai/v1/models, so connectivity reads true',
    async () => {
      const helix = foundry();
      expect(helix.capabilities.models).toBe(true);
      await expect(helix.test.connection()).resolves.toBe(true);
      const models = await helix.models.list();
      expect(models.length).toBeGreaterThan(0);
    },
    TIMEOUT_MS,
  );
});

describe.skipIf(
  VERTEX_ANTHROPIC_MODEL === '' || GEMINI_ENTERPRISE_PROJECT === '' || GEMINI_ENTERPRISE_CREDENTIALS === '',
)('Claude on Vertex AI, live', () => {
  const vertex = () =>
    new Helix({
      transport: new VertexAnthropicTransport({
        projectId: GEMINI_ENTERPRISE_PROJECT,
        location: VERTEX_ANTHROPIC_LOCATION,
        credentials: JSON.parse(GEMINI_ENTERPRISE_CREDENTIALS),
      }),
      encodeOptions: { surface: 'anthropic.vertex' },
    });

  // Same rule as Anthropic proper: Claude 5.x models reject `temperature`.
  const { temperature: _temperature, ...PROMPT_NO_SAMPLING } = PROMPT;

  it(
    'accepts the Vertex-shaped request and returns a decodable response',
    async () => {
      // What only Google can confirm: the publisher prefix, the `:rawPredict`
      // verb, `anthropic_version` in the body and no `model` there.
      const res = await vertex().responses.create({
        ...PROMPT_NO_SAMPLING,
        model: VERTEX_ANTHROPIC_MODEL,
      });

      expect(res.status).toBe('completed');
      expect(res.output_text.length).toBeGreaterThan(0);
      expect(res.usage.input_tokens).toBeGreaterThan(0);
      expect(res.usage.output_tokens).toBeGreaterThan(0);
      expect(res.id).toMatch(/^msg_/);
      expect(res.finish_reason).toBe('end_turn');
    },
    TIMEOUT_MS,
  );

  it(
    'streams through :streamRawPredict to a completed response',
    async () => {
      let done = false;
      for await (const event of vertex().responses.stream({
        ...PROMPT_NO_SAMPLING,
        model: VERTEX_ANTHROPIC_MODEL,
      })) {
        if (event.type === 'response.done') {
          done = true;
          expect(event.response.status).toBe('completed');
          expect(event.response.output_text.length).toBeGreaterThan(0);
        }
      }
      expect(done).toBe(true);
    },
    TIMEOUT_MS,
  );
});
