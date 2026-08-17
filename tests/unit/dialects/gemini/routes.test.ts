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

  it('strips the two extra namings Gemini Enterprise adds for the same thing', () => {
    // Gemini Enterprise qualifies a model by publisher, and optionally by project and
    // region. All three reduce to the bare id the IR compares on.
    expect(
      stripModelPrefix('publishers/google/models/gemini-3.6-flash'),
    ).toBe('gemini-3.6-flash');
    expect(
      stripModelPrefix(
        'projects/p1/locations/us-central1/publishers/google/models/gemini-3.6-flash',
      ),
    ).toBe('gemini-3.6-flash');
  });

  it('strips any publisher, not just google', () => {
    // Model Garden serves `publishers/meta/models/llama-…`.
    expect(
      stripModelPrefix('publishers/meta/models/llama-3.3-70b-instruct-maas'),
    ).toBe('llama-3.3-70b-instruct-maas');
  });

  it('leaves a bare id alone however odd it looks', () => {
    // Anchored, so nothing that merely contains the words is touched.
    expect(stripModelPrefix('my-models/thing')).toBe('my-models/thing');
    expect(stripModelPrefix('publishers/google/tuned/x')).toBe(
      'publishers/google/tuned/x',
    );
  });

  it('builds a plain Gemini path from a Gemini Enterprise-qualified model', () => {
    // The dialect always emits the AI Studio route; turning it into a Gemini Enterprise URL
    // is the transport's job, and it needs the bare id to start from.
    expect(
      routeFor({
        operation: 'responses.create',
        surface: 'gemini.generate',
        model: 'publishers/google/models/gemini-3.6-flash',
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
    // A file id is opaque — `file-…` on OpenAI, `files/…` here, `gs://…` on Gemini Enterprise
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

describe('gemini routes — interactions', () => {
  /** A real id: base64url, so `-` and `_` have to survive. */
  const ID = 'v1_ChdPU0F4YWFtNkFwS2kxZThQZ05lbXdROBIX-abc';

  it('matches the collection path, carrying no data of its own', () => {
    // The opposite of `generateContent`: the model and the streaming flag are
    // back in the body, so the route match has nothing to carry.
    expect(matchRoute('POST', '/v1beta/interactions')).toEqual({
      operation: 'responses.create',
      surface: 'gemini.interactions',
    });
  });

  it('does not ask for alt=sse, because streaming is a body flag here', () => {
    const route = routeFor({
      operation: 'responses.create',
      surface: 'gemini.interactions',
    });
    expect(route.path).toBe('/v1beta/interactions');
    expect(route.query).toBeUndefined();
  });

  it('matches the three lifecycle verbs', () => {
    expect(matchRoute('GET', `/v1beta/interactions/${ID}`)).toEqual({
      operation: 'responses.get',
      surface: 'gemini.interactions',
      responseId: ID,
    });
    expect(matchRoute('DELETE', `/v1beta/interactions/${ID}`)).toEqual({
      operation: 'responses.delete',
      surface: 'gemini.interactions',
      responseId: ID,
    });
    expect(matchRoute('POST', `/v1beta/interactions/${ID}/cancel`)).toEqual({
      operation: 'responses.cancel',
      surface: 'gemini.interactions',
      responseId: ID,
    });
  });

  it('reads cancel as a path segment, not as a custom verb', () => {
    // `:cancel` is the form you would predict from `:generateContent`, and it is
    // wrong — the API spells this one `/cancel`.
    expect(matchRoute('POST', `/v1beta/interactions/${ID}:cancel`)).toBeNull();
  });

  it('rejects malformed interaction paths', () => {
    expect(matchRoute('GET', '/v1beta/interactions/')).toBeNull();
    expect(matchRoute('GET', '/v1beta/interactions/a/b')).toBeNull();
    expect(matchRoute('POST', '/v1beta/interactions/cancel/x')).toBeNull();
    // The collection itself is not listable.
    expect(matchRoute('GET', '/v1beta/interactions')).toBeNull();
  });

  it('does not shadow the generateContent surface', () => {
    // Both are POSTs on the same dialect; the older one must keep working.
    expect(
      matchRoute('POST', '/v1beta/models/gemini-3.6-flash:generateContent'),
    ).toMatchObject({ surface: 'gemini.generate' });
  });

  it('round-trips every interactions route', () => {
    const cases: RouteMatch[] = [
      { operation: 'responses.create', surface: 'gemini.interactions' },
      {
        operation: 'responses.get',
        surface: 'gemini.interactions',
        responseId: ID,
      },
      {
        operation: 'responses.cancel',
        surface: 'gemini.interactions',
        responseId: ID,
      },
      {
        operation: 'responses.delete',
        surface: 'gemini.interactions',
        responseId: ID,
      },
    ];
    for (const match of cases) {
      const { method, path } = routeFor(match);
      expect(matchRoute(method, path)).toEqual(match);
    }
  });
});
