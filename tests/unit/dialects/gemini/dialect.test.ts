import { describe, it, expect } from 'vitest';
import { geminiDialect, dialects } from '../../../../src/dialects/index.js';
import { isHelixError, HelixError } from '../../../../src/core/index.js';
import type { WireRequest } from '../../../../src/core/index.js';
import { loadFixture } from '../../../helpers/fixtures.js';
import { generation } from '../../../helpers/ir.js';

const MODEL = 'gemini-3.6-flash';

const generateRequest = (body: unknown, stream = false): WireRequest => ({
  method: 'POST',
  path: `/v1beta/models/${MODEL}:${stream ? 'streamGenerateContent' : 'generateContent'}`,
  body,
});

describe('gemini dialect — assembly', () => {
  it('is registered alongside openai', () => {
    expect(geminiDialect.name).toBe('gemini');
    expect(dialects.gemini).toBe(geminiDialect);
    expect(Object.keys(dialects).sort()).toEqual(['gemini', 'openai']);
  });

  it('throws not_found for a path it does not serve', () => {
    try {
      geminiDialect.decodeRequest({ method: 'POST', path: '/v1/chat/completions' });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) expect(err.category).toBe('not_found');
    }
  });
});

describe('gemini dialect — the model crosses between URI and IR', () => {
  it('reads the model off the path into the IR', () => {
    const decoded = geminiDialect.decodeRequest(
      generateRequest(loadFixture('gemini', 'simple.request.json')),
    );

    expect(decoded.operation).toBe('responses.create');
    if (decoded.operation !== 'responses.create') return;
    // The body has no model field at all.
    expect(decoded.request.model).toBe(MODEL);
  });

  it('writes the model back into the path, not the body', () => {
    const decoded = geminiDialect.decodeRequest(
      generateRequest(loadFixture('gemini', 'simple.request.json')),
    );
    const { wire } = geminiDialect.encodeRequest(decoded);

    expect(wire.path).toBe(`/v1beta/models/${MODEL}:generateContent`);
    expect((wire.body as Record<string, unknown>).model).toBeUndefined();
  });

  it('reads streaming off the verb and writes it back, with alt=sse', () => {
    const decoded = geminiDialect.decodeRequest(
      generateRequest({ contents: [] }, true),
    );
    expect(decoded.operation === 'responses.create' && decoded.stream).toBe(true);

    const { wire } = geminiDialect.encodeRequest(decoded);
    expect(wire.path).toContain(':streamGenerateContent');
    expect(wire.query).toEqual({ alt: 'sse' });
    // And never as a body flag.
    expect((wire.body as Record<string, unknown>).stream).toBeUndefined();
  });

  it('emits a path with no base URL in it', () => {
    const decoded = geminiDialect.decodeRequest(generateRequest({ contents: [] }));
    expect(geminiDialect.encodeRequest(decoded).wire.path).not.toContain('http');
  });
});

describe('gemini dialect — the full proxy loop', () => {
  it('carries a request out and a response back, byte-exact', () => {
    const inbound = generateRequest(loadFixture('gemini', 'simple.request.json'));

    const decoded = geminiDialect.decodeRequest(inbound);
    const { wire, warnings } = geminiDialect.encodeRequest(decoded);
    expect(warnings).toEqual([]);
    expect(wire.body).toEqual(inbound.body);

    const ir = geminiDialect.decodeResponse(
      { status: 200, body: loadFixture('gemini', 'simple.response.json') },
      decoded,
    );
    expect(generation(ir).output_text).toBe('Echo: Say hello in 3 words.');

    const outbound = geminiDialect.encodeResponse(ir, decoded);
    expect(outbound.status).toBe(200);
    expect((outbound.body as Record<string, any>).candidates[0].content.role)
      .toBe('model');
  });

  it('passes the requested model through for the modelVersion fallback', () => {
    // A Gemini response may omit modelVersion, and the body has no other trace.
    const decoded = geminiDialect.decodeRequest(generateRequest({ contents: [] }));
    const ir = generation(geminiDialect.decodeResponse(
      {
        status: 200,
        body: {
          candidates: [
            { content: { parts: [{ text: 'hi' }], role: 'model' }, finishReason: 'STOP' },
          ],
        },
      },
      decoded,
    ));
    expect(ir.model).toBe(MODEL);
  });

  it('turns the misleading 400 into an auth error, then back to Google shape', () => {
    const decoded = geminiDialect.decodeRequest(generateRequest({ contents: [] }));

    let wire;
    try {
      geminiDialect.decodeResponse(
        { status: 400, body: loadFixture('gemini', 'auth-error.response.json') },
        decoded,
      );
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isHelixError(err)).toBe(true);
      if (isHelixError(err)) {
        // Reported as 400 INVALID_ARGUMENT on the wire; correctly an auth failure.
        expect(err.category).toBe('auth_error');
        wire = geminiDialect.encodeError(err);
      }
    }

    expect((wire?.body as any).error.status).toBe('UNAUTHENTICATED');
  });

  it('reshapes a foreign error into Google form', () => {
    const wire = geminiDialect.encodeError(
      new HelixError({
        category: 'rate_limit',
        message: 'Rate limit reached.',
        provider: 'openai',
        httpStatus: 429,
      }),
    );
    expect(wire.status).toBe(429);
    expect((wire.body as any).error.status).toBe('RESOURCE_EXHAUSTED');
  });
});

describe('gemini dialect — declared gaps fail loudly', () => {
  it('translates a models response into the matching arm', () => {
    const op = geminiDialect.decodeRequest({
      method: 'GET',
      path: '/v1beta/models',
    });
    const decoded = geminiDialect.decodeResponse(
      { status: 200, body: loadFixture('gemini', 'models-list.response.json') },
      op,
    );

    expect(decoded.operation).toBe('models.list');
    if (decoded.operation !== 'models.list') return;

    // The `models/` prefix is stripped, so ids compare with OpenAI's.
    expect(decoded.models[0]?.id).not.toContain('models/');
    expect(decoded.models.map((m) => m.id)).toContain('gemini-3.6-flash');
    // Gemini reports what OpenAI does not, and vice versa.
    expect(decoded.models[0]?.context_window).toBeGreaterThan(0);
    expect(decoded.models[0]?.created_at).toBeNull();
    expect(decoded.models[0]?.owned_by).toBeUndefined();
  });

  it('still produces a terminal event for an empty stream', async () => {
    // A connection that opened and closed with nothing in it.
    const op = geminiDialect.decodeRequest(generateRequest({ contents: [] }, true));

    const events = [];
    for await (const event of geminiDialect.decodeStream(
      (async function* () {})(),
      op,
    )) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('response.done');
    if (events[0]?.type !== 'response.done') return;
    expect(events[0].response.status).toBe('in_progress');
  });
});
