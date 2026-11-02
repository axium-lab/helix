import { describe, it, expect } from 'vitest';
import { openaiDialect, geminiDialect, anthropicDialect } from '../../src/dialects/index.js';
import {
  OpenAICompatibleTransport,
  GeminiTransport,
  AnthropicTransport,
} from '../../src/transports/index.js';
import { isHelixError } from '../../src/core/index.js';
import type { WireRequest, WireResponse } from '../../src/core/index.js';
import { loadFixture } from '../helpers/fixtures.js';
import { MOCK, SKIP_MOCK, NETWORK_TIMEOUT_MS } from '../helpers/mock-server.js';

/**
 * Cross-dialect proxying over real HTTP.
 *
 * The same five lines Axium will run in a route handler, except the middle one now
 * talks to a server. Phase 18 proved the translation was self-consistent; this
 * proves the translated request is one a provider actually accepts.
 */

describe.skipIf(SKIP_MOCK)('proxying over real HTTP', () => {
  const geminiTransport = new GeminiTransport({
    apiKey: MOCK.apiKey,
    baseUrl: MOCK.geminiBaseUrl,
  });
  const openaiTransport = new OpenAICompatibleTransport({
    baseUrl: MOCK.openaiBaseUrl,
    apiKey: MOCK.apiKey,
  });
  const anthropicTransport = new AnthropicTransport({
    apiKey: MOCK.apiKey,
    baseUrl: MOCK.anthropicBaseUrl,
  });

  it(
    'serves an OpenAI client from an Anthropic provider',
    async () => {
      const inbound: WireRequest = {
        method: 'POST',
        path: '/v1/chat/completions',
        body: loadFixture('openai', 'simple.request.json'),
      };

      const decoded = openaiDialect.decodeRequest(inbound);
      const { wire, warnings } = anthropicDialect.encodeRequest(decoded);
      const upstream = await anthropicTransport.send(wire);
      const ir = anthropicDialect.decodeResponse(upstream, decoded);
      const outbound = openaiDialect.encodeResponse(ir, decoded);

      // The fixture sets max_tokens, so nothing had to be supplied.
      expect(warnings).toEqual([]);
      expect(upstream.status).toBe(200);

      const body = outbound.body as Record<string, any>;
      expect(body.object).toBe('chat.completion');
      expect(body.choices[0].finish_reason).toBe('stop');
      expect(body.choices[0].message.content).toContain('Say hello in 3 words.');
      expect(body.usage.prompt_tokens).toBeGreaterThan(0);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'serves an Anthropic client from an OpenAI provider',
    async () => {
      const inbound: WireRequest = {
        method: 'POST',
        path: '/v1/messages',
        body: loadFixture('anthropic', 'simple.request.json'),
      };

      const decoded = anthropicDialect.decodeRequest(inbound);
      const { wire } = openaiDialect.encodeRequest(decoded);
      const upstream = await openaiTransport.send(wire);
      const ir = openaiDialect.decodeResponse(upstream, decoded);
      const outbound = anthropicDialect.encodeResponse(ir, decoded);

      const body = outbound.body as Record<string, any>;
      expect(body.type).toBe('message');
      expect(body.role).toBe('assistant');
      expect(body.stop_reason).toBe('end_turn');
      expect(body.content[0].text).toContain('Say hello in 3 words.');
      expect(body.usage.input_tokens).toBeGreaterThan(0);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'serves an Anthropic client from a Gemini provider',
    async () => {
      const inbound: WireRequest = {
        method: 'POST',
        path: '/v1/messages',
        body: loadFixture('anthropic', 'simple.request.json'),
      };

      const decoded = anthropicDialect.decodeRequest(inbound);
      const { wire } = geminiDialect.encodeRequest(decoded);
      const upstream = await geminiTransport.send(wire);
      const ir = geminiDialect.decodeResponse(upstream, decoded);
      const outbound = anthropicDialect.encodeResponse(ir, decoded);

      const body = outbound.body as Record<string, any>;
      expect(body.type).toBe('message');
      expect(body.content[0].text).toContain('Say hello in 3 words.');
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'serves an OpenAI client from a Gemini provider',
    async () => {
      // A client's raw request, in OpenAI's format.
      const inbound: WireRequest = {
        method: 'POST',
        path: '/v1/chat/completions',
        body: loadFixture('openai', 'simple.request.json'),
      };

      // ── the five lines ──
      const decoded = openaiDialect.decodeRequest(inbound);
      const { wire, warnings } = geminiDialect.encodeRequest(decoded);
      const upstream = await geminiTransport.send(wire);
      const ir = geminiDialect.decodeResponse(upstream, decoded);
      const outbound = openaiDialect.encodeResponse(ir, decoded);

      expect(warnings).toEqual([]);
      expect(upstream.status).toBe(200);

      // The client receives a shape its SDK recognises...
      const body = outbound.body as Record<string, any>;
      expect(body.object).toBe('chat.completion');
      expect(body.choices[0].message.role).toBe('assistant');
      expect(body.choices[0].finish_reason).toBe('stop');
      // ...carrying an answer that came from Gemini.
      expect(body.choices[0].message.content).toContain('Say hello in 3 words.');
      expect(body.usage.prompt_tokens).toBeGreaterThan(0);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'serves a Gemini client from an OpenAI provider',
    async () => {
      const inbound: WireRequest = {
        method: 'POST',
        path: '/v1beta/models/gpt-4o-mini:generateContent',
        body: loadFixture('gemini', 'simple.request.json'),
      };

      const decoded = geminiDialect.decodeRequest(inbound);
      const { wire } = openaiDialect.encodeRequest(decoded);
      const upstream = await openaiTransport.send(wire);
      const ir = openaiDialect.decodeResponse(upstream, decoded);
      const outbound = geminiDialect.encodeResponse(ir, decoded);

      const body = outbound.body as Record<string, any>;
      expect(body.candidates[0].content.role).toBe('model');
      expect(body.candidates[0].content.parts[0].text).toContain(
        'Say hello in 3 words.',
      );
      expect(body.candidates[0].finishReason).toBe('STOP');
      expect(body.object).toBeUndefined();
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'sends a translated Gemini body the server actually accepts',
    async () => {
      // The claim this settles: an OpenAI request translated to Gemini is not just
      // internally consistent, it is *valid*. A wrong field name or a schema key
      // Gemini rejects would be a 400 here.
      const decoded = openaiDialect.decodeRequest({
        method: 'POST',
        path: '/v1/chat/completions',
        body: loadFixture('openai', 'tool-roundtrip.request.json'),
      });
      const { wire, warnings } = geminiDialect.encodeRequest(decoded);

      // Warnings are expected: `additionalProperties` had to be stripped from the
      // tool schema, and parallel_tool_calls has no Gemini equivalent.
      expect(warnings.map((w) => w.param).sort()).toEqual([
        'parallel_tool_calls',
        'schema',
      ]);

      const upstream = await geminiTransport.send(wire);
      expect(upstream.status).toBe(200);
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'delivers a Gemini failure to an OpenAI client in OpenAI form',
    async () => {
      const badGemini = new GeminiTransport({
        apiKey: MOCK.invalidApiKey,
        baseUrl: MOCK.geminiBaseUrl,
      });

      const decoded = openaiDialect.decodeRequest({
        method: 'POST',
        path: '/v1/chat/completions',
        body: loadFixture('openai', 'simple.request.json'),
      });
      const { wire } = geminiDialect.encodeRequest(decoded);
      const upstream = await badGemini.send(wire);

      let clientError: WireResponse | undefined;
      try {
        geminiDialect.decodeResponse(upstream, decoded);
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(isHelixError(err)).toBe(true);
        if (isHelixError(err)) {
          // Google sent 400 INVALID_ARGUMENT; the truth is in details[].reason.
          expect(err.category).toBe('auth_error');
          clientError = openaiDialect.encodeError(err);
        }
      }

      // The OpenAI client gets an OpenAI-shaped error with the corrected meaning,
      // so its `catch` still matches.
      const body = clientError?.body as Record<string, any>;
      expect(body.error.type).toBe('invalid_request_error');
      expect(body.error.code).toBe('invalid_api_key');
    },
    NETWORK_TIMEOUT_MS,
  );

  it(
    'never puts a base URL in a dialect-built path',
    async () => {
      // The invariant that lets one dialect reach OpenAI, Azure, Groq or this mock
      // unchanged. Verified against the request that actually shipped.
      const decoded = openaiDialect.decodeRequest({
        method: 'POST',
        path: '/v1/chat/completions',
        body: loadFixture('openai', 'simple.request.json'),
      });
      const { wire } = geminiDialect.encodeRequest(decoded);

      expect(wire.path.startsWith('/')).toBe(true);
      expect(wire.path).not.toContain('llm-mock');

      // And the transport is what makes it absolute.
      const prepared = await geminiTransport.prepare(wire);
      expect(prepared.path).toBe(wire.path);
    },
    NETWORK_TIMEOUT_MS,
  );
});
