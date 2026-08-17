import { describe, it, expect } from 'vitest';
import { Helix } from '../../src/sdk/index.js';
import {
  GeminiEnterpriseTransport,
  OpenAICompatibleTransport,
} from '../../src/transports/index.js';
import { openaiDialect, geminiDialect } from '../../src/dialects/index.js';
import { isHelixError } from '../../src/core/index.js';
import type { HelixRequest } from '../../src/core/index.js';
import { MOCK, SKIP_MOCK, NETWORK_TIMEOUT_MS } from '../helpers/mock-server.js';

/**
 * Gemini Enterprise against a real HTTP server.
 *
 * This tier is where the design claim stops being an argument and becomes a
 * result: a second endpoint, over a dialect written for a different one, with no
 * translation code between them. The unit suite can only show that the transport
 * builds the URL it intended to; only a server that was not written by us can say
 * whether that URL was right.
 *
 * A static `accessToken` is used because llm-mock validates a fixed bearer key and
 * cannot mint one. That is the reason the escape hatch exists in the first place —
 * without it Gemini Enterprise would have no coverage above the unit tier at all.
 */

const geminiEnterpriseHelix = () =>
  new Helix({
    transport: new GeminiEnterpriseTransport({
      projectId: 'mock-project',
      location: 'us-central1',
      accessToken: MOCK.apiKey,
      baseUrl: MOCK.geminiEnterpriseBaseUrl,
    }),
  });

const PROMPT: HelixRequest = {
  model: 'gemini-3.6-flash',
  instructions: 'Be concise.',
  input: [{ role: 'user', content: [{ type: 'input_text', text: 'Say hello.' }] }],
  max_output_tokens: 64,
};

describe.skipIf(SKIP_MOCK)('Gemini Enterprise against llm-mock', () => {
  it(
    'completes a generation through the unmodified gemini dialect',
    async () => {
      const helix = geminiEnterpriseHelix();
      const res = await helix.responses.create(PROMPT);

      expect(helix.dialect).toBe(geminiDialect);
      expect(res.object).toBe('response');
      expect(res.status).toBe('completed');
      expect(res.finish_reason).toBe('end_turn');
      // The mock echoes the prompt, which proves the request arrived intact at a
      // publisher-model URL the dialect never knew it was building.
      expect(res.output_text).toContain('Say hello.');
      expect(res.usage.total_tokens).toBeGreaterThan(0);
      expect(res.metadata.provider).toBe('gemini');
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'streams from the publisher-model URL',
    async () => {
      const events = [];
      for await (const event of geminiEnterpriseHelix().responses.stream(PROMPT)) {
        events.push(event);
      }

      expect(events[0]?.type).toBe('response.start');
      const done = events[events.length - 1];
      expect(done?.type).toBe('response.done');
      if (done?.type !== 'response.done') return;

      expect(done.response.output_text).toContain('Say hello.');
      expect(done.response.finish_reason).toBe('end_turn');
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'lists models out of a publisherModels envelope',
    async () => {
      // The end-to-end proof of the tolerant decode: over real HTTP, from an
      // envelope AI Studio never sends, with `publishers/google/models/` names
      // reduced to the bare ids the IR compares on.
      const models = await geminiEnterpriseHelix().models.list();

      expect(models.length).toBeGreaterThan(0);
      expect(models.every((m) => !m.id.includes('/'))).toBe(true);
      expect(models.every((m) => m.object === 'model')).toBe(true);
      expect(models.some((m) => m.id.startsWith('gemini-'))).toBe(true);

      // Gemini Enterprise reports no token limits, and none are invented.
      expect(models[0]?.display_name).toBeTruthy();
      expect(models[0]?.context_window).toBeUndefined();
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'fetches a single model',
    async () => {
      const model = await geminiEnterpriseHelix().models.get('gemini-3.6-flash');
      expect(model.id).toBe('gemini-3.6-flash');
      expect(model.display_name).toBeTruthy();
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'passes a connection check',
    async () => {
      expect(await geminiEnterpriseHelix().test.connection()).toBe(true);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'maps a rejected bearer token to auth_error',
    async () => {
      // Gemini Enterprise answers with the standard Google error envelope, so the gemini
      // dialect's decoder classifies it with no Gemini Enterprise-specific code.
      const helix = new Helix({
        transport: new GeminiEnterpriseTransport({
          projectId: 'mock-project',
          location: 'us-central1',
          accessToken: MOCK.invalidApiKey,
          baseUrl: MOCK.geminiEnterpriseBaseUrl,
        }),
      });

      await expect(helix.models.list()).rejects.toSatisfy((err: unknown) => {
        if (!isHelixError(err)) return false;
        expect(err.category).toBe('auth_error');
        expect(err.httpStatus).toBe(401);
        expect(err.provider).toBe('gemini');
        return true;
      });
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'reports a failed connection check as false rather than throwing',
    async () => {
      const helix = new Helix({
        transport: new GeminiEnterpriseTransport({
          projectId: 'mock-project',
          location: 'us-central1',
          accessToken: MOCK.invalidApiKey,
          baseUrl: MOCK.geminiEnterpriseBaseUrl,
        }),
      });

      expect(await helix.test.connection()).toBe(false);
    },
    NETWORK_TIMEOUT_MS,
  );
});

describe.skipIf(SKIP_MOCK)('Gemini Enterprise as a proxy target', () => {
  it(
    'serves an OpenAI client from Gemini Enterprise, in both directions',
    async () => {
      // The full journey, with a real server at the far end: an OpenAI-shaped
      // request in, translated through the IR, sent to Gemini Enterprise, and written back
      // in the shape the client asked in. Neither dialect learned the other
      // exists, and the gemini one never learned Gemini Enterprise exists either.
      const clientRequest = {
        method: 'POST' as const,
        path: '/v1/chat/completions',
        body: {
          model: 'gemini-3.6-flash',
          messages: [{ role: 'user', content: 'Say hello.' }],
        },
      };

      const decoded = openaiDialect.decodeRequest(clientRequest);
      const transport = new GeminiEnterpriseTransport({
        projectId: 'mock-project',
        location: 'us-central1',
        accessToken: MOCK.apiKey,
        baseUrl: MOCK.geminiEnterpriseBaseUrl,
      });

      const { wire } = geminiDialect.encodeRequest(decoded);
      const upstream = await transport.send(wire);
      const ir = geminiDialect.decodeResponse(upstream, decoded);
      const clientResponse = openaiDialect.encodeResponse(ir, decoded);

      expect(clientResponse.status).toBe(200);
      const body = clientResponse.body as Record<string, any>;
      expect(body.object).toBe('chat.completion');
      expect(body.choices[0].message.content).toContain('Say hello.');
      expect(body.choices[0].finish_reason).toBe('stop');
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'serves a Gemini Enterprise catalogue to an OpenAI client',
    async () => {
      // Model ids survive the round trip bare, which is what makes them usable as
      // the `model` field of a follow-up request from the same client.
      const listRequest = { method: 'GET' as const, path: '/v1/models' };
      const decoded = openaiDialect.decodeRequest(listRequest);

      const transport = new GeminiEnterpriseTransport({
        projectId: 'mock-project',
        location: 'us-central1',
        accessToken: MOCK.apiKey,
        baseUrl: MOCK.geminiEnterpriseBaseUrl,
      });

      const { wire } = geminiDialect.encodeRequest(decoded);
      const ir = geminiDialect.decodeResponse(await transport.send(wire), decoded);
      const body = openaiDialect.encodeResponse(ir, decoded).body as Record<
        string,
        any
      >;

      expect(body.object).toBe('list');
      expect(body.data.length).toBeGreaterThan(0);
      expect(body.data.every((m: { id: string }) => !m.id.includes('/'))).toBe(
        true,
      );
    },
    NETWORK_TIMEOUT_MS,
  );
});

describe.skipIf(SKIP_MOCK)('Gemini Enterprise — what it does not serve', () => {
  it(
    'is the same server that does serve these under the Gemini prefix',
    async () => {
      // Guards the claim behind `responseState: false` and `files: false`: the
      // absence is Gemini Enterprise's, not the mock's. The same llm-mock instance serves
      // both surfaces one prefix over.
      const gemini = new OpenAICompatibleTransport({
        baseUrl: MOCK.geminiBaseUrl,
        apiKey: MOCK.apiKey,
      });
      const onGemini = await gemini.send({
        method: 'GET',
        path: '/v1beta/files',
        headers: { 'x-goog-api-key': MOCK.apiKey },
      });
      expect(onGemini.status).toBe(200);

      const geminiEnterprise = new OpenAICompatibleTransport({
        baseUrl: MOCK.geminiEnterpriseBaseUrl,
        apiKey: MOCK.apiKey,
      });
      const onGeminiEnterprise = await geminiEnterprise.send({ method: 'GET', path: '/v1/files' });
      expect(onGeminiEnterprise.status).toBe(404);
    },
    NETWORK_TIMEOUT_MS,
  );
});
