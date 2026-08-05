import { describe, it, expect } from 'vitest';
import {
  matchRoute,
  routeFor,
  stripModelPrefix,
} from '../../../../src/dialects/gemini/routes.js';
import type { RouteMatch } from '../../../../src/dialects/gemini/routes.js';
import { matchRoute as matchOpenAI } from '../../../../src/dialects/openai/routes.js';

describe('gemini routes — the model lives in the URI', () => {
  it('extracts the model from the path, not the body', () => {
    // The reason encodeRequest returns a whole WireRequest rather than a body.
    expect(
      matchRoute('POST', '/v1beta/models/gemini-3.6-flash:generateContent'),
    ).toEqual({
      operation: 'responses.create',
      surface: 'gemini.generate',
      model: 'gemini-3.6-flash',
      stream: false,
    });
  });

  it('reads streaming off the verb, not off a body flag', () => {
    // OpenAI says `stream: true` in the body; Gemini uses a different method.
    const match = matchRoute(
      'POST',
      '/v1beta/models/gemini-3.6-flash:streamGenerateContent',
    );
    expect(match).toMatchObject({ stream: true, model: 'gemini-3.6-flash' });
  });

  it('accepts both v1beta and v1', () => {
    expect(matchRoute('POST', '/v1/models/gemini-3.6-flash:generateContent'))
      .toEqual(
        matchRoute('POST', '/v1beta/models/gemini-3.6-flash:generateContent'),
      );
  });

  it('handles model ids containing dots and dashes', () => {
    expect(
      matchRoute('POST', '/v1beta/models/gemini-3.1-pro-preview:generateContent'),
    ).toMatchObject({ model: 'gemini-3.1-pro-preview' });
  });

  it('recognises the model routes', () => {
    expect(matchRoute('GET', '/v1beta/models')).toEqual({
      operation: 'models.list',
      surface: 'gemini.models',
    });
    expect(matchRoute('GET', '/v1beta/models/gemini-3.6-flash')).toEqual({
      operation: 'models.get',
      surface: 'gemini.models',
      model: 'gemini-3.6-flash',
    });
  });

  it('returns null for verbs outside this scope', () => {
    for (const verb of ['countTokens', 'embedContent', 'batchGenerateContent']) {
      expect(matchRoute('POST', `/v1beta/models/gemini-3.6-flash:${verb}`))
        .toBeNull();
    }
  });

  it('returns null for malformed generation paths', () => {
    // No verb at all.
    expect(matchRoute('POST', '/v1beta/models/gemini-3.6-flash')).toBeNull();
    // No model.
    expect(matchRoute('POST', '/v1beta/models/:generateContent')).toBeNull();
    // Tuned models are a different resource, not supported.
    expect(
      matchRoute('POST', '/v1beta/tunedModels/my-model:generateContent'),
    ).toBeNull();
  });

  it('does not claim an OpenAI path, and vice versa', () => {
    // With three dialects and a router probing for ownership, this stops being
    // obvious.
    expect(matchRoute('POST', '/v1/chat/completions')).toBeNull();
    expect(
      matchOpenAI('POST', '/v1beta/models/gemini-3.6-flash:generateContent'),
    ).toBeNull();
  });
});

describe('gemini routes — outbound', () => {
  it('asks for SSE when streaming', () => {
    // Without alt=sse, Gemini answers :streamGenerateContent with one big JSON
    // array rather than a stream — a completely different thing to parse.
    const route = routeFor({
      operation: 'responses.create',
      surface: 'gemini.generate',
      model: 'gemini-3.6-flash',
      stream: true,
    });
    expect(route.path).toBe('/v1beta/models/gemini-3.6-flash:streamGenerateContent');
    expect(route.query).toEqual({ alt: 'sse' });
  });

  it('sends no query for a non-streaming request', () => {
    const route = routeFor({
      operation: 'responses.create',
      surface: 'gemini.generate',
      model: 'gemini-3.6-flash',
      stream: false,
    });
    expect(route.query).toBeUndefined();
  });

  it('emits no base URL, only a path', () => {
    const route = routeFor({
      operation: 'models.list',
      surface: 'gemini.models',
    });
    expect(route.path).toBe('/v1beta/models');
    expect(route.path).not.toContain('http');
  });
});

describe('gemini routes — the models/ prefix inconsistency', () => {
  it('strips the prefix Gemini uses in some places but not others', () => {
    // models.list returns `name: "models/gemini-3.6-flash"`, but the generation
    // URI wants the bare id. The IR keeps the bare form so `model` stays
    // interchangeable with OpenAI's `gpt-4o-mini`.
    expect(stripModelPrefix('models/gemini-3.6-flash')).toBe('gemini-3.6-flash');
    expect(stripModelPrefix('gemini-3.6-flash')).toBe('gemini-3.6-flash');
  });

  it('accepts a prefixed model when building a path', () => {
    expect(
      routeFor({
        operation: 'responses.create',
        surface: 'gemini.generate',
        model: 'models/gemini-3.6-flash',
        stream: false,
      }).path,
    ).toBe('/v1beta/models/gemini-3.6-flash:generateContent');
  });
});

describe('gemini routes — round trip', () => {
  const cases: RouteMatch[] = [
    {
      operation: 'responses.create',
      surface: 'gemini.generate',
      model: 'gemini-3.6-flash',
      stream: false,
    },
    {
      operation: 'responses.create',
      surface: 'gemini.generate',
      model: 'gemini-3.6-flash',
      stream: true,
    },
    { operation: 'models.list', surface: 'gemini.models' },
    {
      operation: 'models.get',
      surface: 'gemini.models',
      model: 'gemini-3.6-flash',
    },
  ];

  it.each(cases)('$operation survives routeFor → matchRoute', (match) => {
    const { method, path } = routeFor(match);
    expect(matchRoute(method, path)).toEqual(match);
  });
});

describe('gemini routes — files', () => {
  it('matches the upload path, which sits outside the versioned surface', () => {
    // `/upload/v1beta/files` puts a segment *before* the version, so the usual
    // version-stripping normaliser cannot reach it.
    expect(matchRoute('POST', '/upload/v1beta/files')).toEqual({
      operation: 'files.create',
      surface: 'gemini.files',
    });
    expect(
      matchRoute('POST', '/upload/v1beta/files?uploadType=resumable'),
    ).toEqual({ operation: 'files.create', surface: 'gemini.files' });
  });

  it('keeps the files/ prefix, unlike model ids', () => {
    // A file id is opaque — `file-…` on OpenAI, `files/…` here, `gs://…` on Vertex
    // — so the prefixed form is canonical and nothing should parse it.
    expect(matchRoute('GET', '/v1beta/files/abc123')).toEqual({
      operation: 'files.get',
      surface: 'gemini.files',
      fileId: 'files/abc123',
    });
    expect(matchRoute('DELETE', '/v1beta/files/abc123')).toEqual({
      operation: 'files.delete',
      surface: 'gemini.files',
      fileId: 'files/abc123',
    });
  });

  it('matches the listing', () => {
    expect(matchRoute('GET', '/v1beta/files')).toEqual({
      operation: 'files.list',
      surface: 'gemini.files',
    });
  });

  it('strips the prefix when building a path, and restores it when reading', () => {
    const match: RouteMatch = {
      operation: 'files.get',
      surface: 'gemini.files',
      fileId: 'files/abc123',
    };
    const { method, path } = routeFor(match);

    expect(path).toBe('/v1beta/files/abc123');
    expect(matchRoute(method, path)).toEqual(match);
  });

  it('round-trips the four verbs', () => {
    const cases: RouteMatch[] = [
      { operation: 'files.create', surface: 'gemini.files' },
      { operation: 'files.list', surface: 'gemini.files' },
      { operation: 'files.get', surface: 'gemini.files', fileId: 'files/x' },
      { operation: 'files.delete', surface: 'gemini.files', fileId: 'files/x' },
    ];
    for (const match of cases) {
      const { method, path } = routeFor(match);
      expect(matchRoute(method, path)).toEqual(match);
    }
  });

  it('does not confuse a file path with a model path', () => {
    expect(matchRoute('GET', '/v1beta/models/gemini-3.6-flash')).toMatchObject({
      operation: 'models.get',
    });
    expect(matchRoute('GET', '/v1beta/files/abc')).toMatchObject({
      operation: 'files.get',
    });
  });
});
