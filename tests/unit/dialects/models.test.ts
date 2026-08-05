import { describe, it, expect } from 'vitest';
import { openaiDialect, geminiDialect } from '../../../src/dialects/index.js';
import { expectOperation } from '../../../src/core/index.js';
import type { DecodedRequest, ModelInfo } from '../../../src/core/index.js';
import { loadFixture } from '../../helpers/fixtures.js';

/**
 * Model listing across both dialects.
 *
 * The resource where the providers agree least: between them the fields are almost
 * disjoint, so this is really a test that `ModelInfo` is honest about that rather
 * than inventing a common shape.
 */

const listOp = (dialect: 'openai' | 'gemini'): DecodedRequest =>
  dialect === 'openai'
    ? openaiDialect.decodeRequest({ method: 'GET', path: '/v1/models' })
    : geminiDialect.decodeRequest({ method: 'GET', path: '/v1beta/models' });

const getOp = (dialect: 'openai' | 'gemini', id: string): DecodedRequest =>
  dialect === 'openai'
    ? openaiDialect.decodeRequest({ method: 'GET', path: `/v1/models/${id}` })
    : geminiDialect.decodeRequest({ method: 'GET', path: `/v1beta/models/${id}` });

const decodeList = (dialect: 'openai' | 'gemini'): ModelInfo[] => {
  const d = dialect === 'openai' ? openaiDialect : geminiDialect;
  return expectOperation(
    d.decodeResponse(
      { status: 200, body: loadFixture(dialect, 'models-list.response.json') },
      listOp(dialect),
    ),
    'models.list',
  ).models;
};

describe('models — the providers report almost disjoint fields', () => {
  const openai = decodeList('openai');
  const gemini = decodeList('gemini');

  it('agrees only on the id', () => {
    // Which is why `ModelInfo` requires only `id` and makes everything else
    // optional. Pretending to a common shape would mean inventing values.
    for (const model of [...openai, ...gemini]) {
      expect(model.id).toBeTruthy();
      expect(model.object).toBe('model');
    }

    // OpenAI: ownership and a timestamp, nothing else.
    expect(openai[0]?.owned_by).toBe('openai');
    expect(openai[0]?.created_at).toBeTypeOf('number');
    expect(openai[0]?.context_window).toBeUndefined();
    expect(openai[0]?.display_name).toBeUndefined();

    // Gemini: descriptions and limits, no ownership and no timestamp.
    expect(gemini[0]?.display_name).toBeTruthy();
    expect(gemini[0]?.context_window).toBeGreaterThan(0);
    expect(gemini[0]?.max_output_tokens).toBeGreaterThan(0);
    expect(gemini[0]?.owned_by).toBeUndefined();
    expect(gemini[0]?.created_at).toBeNull();
  });

  it('normalises ids so they are comparable across providers', () => {
    // Gemini's wire form is `models/gemini-3.6-flash`.
    const raw = loadFixture('gemini', 'models-list.response.json');
    expect(raw.models[0].name).toContain('models/');
    expect(gemini.every((m) => !m.id.includes('/'))).toBe(true);
  });

  it('keeps the untouched entry for anything not normalised', () => {
    // Gemini reports supportedGenerationMethods, topK, thinking — none of which
    // have an IR field, and all of which stay reachable.
    const raw = gemini[0]?.metadata?.raw as Record<string, unknown>;
    expect(raw.supportedGenerationMethods).toBeDefined();
    expect(gemini[0]?.metadata?.provider).toBe('gemini');
  });

  it('preserves the provider ordering rather than sorting', () => {
    // v0.1 sorted by id. That discards whatever order the provider chose, which
    // can be meaningful, in exchange for something a caller can do in one line.
    const raw = loadFixture('openai', 'models-list.response.json');
    expect(openai.map((m) => m.id)).toEqual(
      raw.data.map((m: { id: string }) => m.id),
    );
  });
});

describe('models — models.get', () => {
  it('decodes a single model on both dialects', () => {
    const fromOpenAI = expectOperation(
      openaiDialect.decodeResponse(
        { status: 200, body: loadFixture('openai', 'model-get.response.json') },
        getOp('openai', 'gpt-4o-mini'),
      ),
      'models.get',
    ).model;
    expect(fromOpenAI.id).toBe('gpt-4o-mini');
    expect(fromOpenAI.owned_by).toBe('openai');

    const fromGemini = expectOperation(
      geminiDialect.decodeResponse(
        { status: 200, body: loadFixture('gemini', 'model-get.response.json') },
        getOp('gemini', 'gemini-3.6-flash'),
      ),
      'models.get',
    ).model;
    expect(fromGemini.id).toBe('gemini-3.6-flash');
    expect(fromGemini.context_window).toBe(1048576);
  });
});

describe('models — round trip', () => {
  it.each(['openai', 'gemini'] as const)(
    '%s survives decode → encode',
    (dialect) => {
      const d = dialect === 'openai' ? openaiDialect : geminiDialect;
      const wire = loadFixture(dialect, 'models-list.response.json');
      const models = decodeList(dialect);

      const body = d.encodeResponse(
        { operation: 'models.list', models },
        listOp(dialect),
      ).body as Record<string, any>;

      if (dialect === 'openai') {
        expect(body.object).toBe('list');
        expect(body.data).toEqual(wire.data);
      } else {
        // Only the fields the IR models come back; Gemini's extras (topK,
        // supportedGenerationMethods) are not re-emitted.
        expect(body.models[0].name).toBe(wire.models[0].name);
        expect(body.models[0].inputTokenLimit).toBe(wire.models[0].inputTokenLimit);
      }
    },
  );
});

describe('models — cross-dialect', () => {
  it('serves a Gemini catalogue to an OpenAI client', () => {
    const clientOp = listOp('openai');
    const models = decodeList('gemini');

    const body = openaiDialect.encodeResponse(
      { operation: 'models.list', models },
      clientOp,
    ).body as Record<string, any>;

    expect(body.object).toBe('list');
    expect(body.data[0].id).toBe('gemini-3.1-pro-preview');

    // The two defaults this needs, because Gemini supplies neither field.
    // `created: 0` reads as 1970 — visibly wrong rather than plausibly wrong.
    expect(body.data[0].created).toBe(0);
    expect(body.data[0].owned_by).toBe('system');
  });

  it('serves an OpenAI catalogue to a Gemini client', () => {
    const models = decodeList('openai');
    const body = geminiDialect.encodeResponse(
      { operation: 'models.list', models },
      listOp('gemini'),
    ).body as Record<string, any>;

    expect(body.models[0].name).toBe('models/gpt-4.1');
    // Nothing invented: an OpenAI model has no token limits, so none are emitted.
    // A fabricated context window would have a client sizing prompts against a lie.
    expect(body.models[0].inputTokenLimit).toBeUndefined();
    expect(body.models[0].displayName).toBeUndefined();
  });
});
