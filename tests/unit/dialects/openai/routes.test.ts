import { describe, it, expect } from 'vitest';
import {
  matchRoute,
  routeFor,
} from '../../../../src/dialects/openai/routes.js';
import type { RouteMatch } from '../../../../src/dialects/openai/routes.js';

describe('openai routes — matching', () => {
  it('distinguishes the two POST surfaces', () => {
    // Same operation, two non-interchangeable shapes. Getting this wrong means
    // answering a chat/completions client with a `response` object.
    expect(matchRoute('POST', '/v1/chat/completions')).toEqual({
      operation: 'responses.create',
      surface: 'openai.chat',
    });
    expect(matchRoute('POST', '/v1/responses')).toEqual({
      operation: 'responses.create',
      surface: 'openai.responses',
    });
  });

  it('accepts the path with or without the version prefix', () => {
    // A raw client request carries `/v1/...` because OpenAI SDKs put the version
    // in their base URL. A proxy that already routed on a prefix may not.
    expect(matchRoute('POST', '/chat/completions')).toEqual(
      matchRoute('POST', '/v1/chat/completions'),
    );
    expect(matchRoute('GET', '/models')).toEqual(matchRoute('GET', '/v1/models'));
  });

  it('ignores query strings and trailing slashes', () => {
    expect(matchRoute('GET', '/v1/models?limit=10')).toEqual({
      operation: 'models.list',
      surface: 'openai.models',
    });
    expect(matchRoute('GET', '/v1/models/')).toEqual({
      operation: 'models.list',
      surface: 'openai.models',
    });
  });

  it('extracts the model id for models.get', () => {
    expect(matchRoute('GET', '/v1/models/gpt-4o-mini')).toEqual({
      operation: 'models.get',
      surface: 'openai.models',
      model: 'gpt-4o-mini',
    });
  });

  it('returns null for paths this dialect does not serve', () => {
    // null rather than throwing: decodeRequest turns it into a not_found error,
    // but a router probing for ownership wants a boolean.
    expect(matchRoute('POST', '/v1/embeddings')).toBeNull();
    expect(matchRoute('GET', '/v1/nope')).toBeNull();
    expect(matchRoute('DELETE', '/v1/models/gpt-4o')).toBeNull();
    // A Gemini path must not be claimed by the OpenAI dialect.
    expect(
      matchRoute('POST', '/v1beta/models/gemini-3.6-flash:generateContent'),
    ).toBeNull();
  });

  it('does not treat a nested path as a model id', () => {
    expect(matchRoute('GET', '/v1/models/foo/bar')).toBeNull();
  });

  it('rejects the wrong method for a known path', () => {
    expect(matchRoute('GET', '/v1/chat/completions')).toBeNull();
    expect(matchRoute('POST', '/v1/models')).toBeNull();
  });
});

describe('openai routes — round trip', () => {
  const cases: RouteMatch[] = [
    { operation: 'responses.create', surface: 'openai.chat' },
    { operation: 'responses.create', surface: 'openai.responses' },
    { operation: 'models.list', surface: 'openai.models' },
    { operation: 'models.get', surface: 'openai.models', model: 'gpt-4o-mini' },
  ];

  it.each(cases)('$operation/$surface survives routeFor → matchRoute', (match) => {
    // The invariant that keeps the two directions from drifting: what we emit is
    // what we accept.
    const { method, path } = routeFor(match);
    expect(matchRoute(method, path)).toEqual(match);
  });

  it('always emits the version prefix', () => {
    // So the emitted path is byte-identical to what a client would send, which is
    // what makes the round trip above exact.
    for (const match of cases) {
      expect(routeFor(match).path.startsWith('/v1/')).toBe(true);
    }
  });
});

describe('openai routes — files', () => {
  it('matches the four verbs', () => {
    expect(matchRoute('POST', '/v1/files')).toEqual({
      operation: 'files.create',
      surface: 'openai.files',
    });
    expect(matchRoute('GET', '/v1/files')).toEqual({
      operation: 'files.list',
      surface: 'openai.files',
    });
    expect(matchRoute('GET', '/v1/files/file-abc123')).toEqual({
      operation: 'files.get',
      surface: 'openai.files',
      fileId: 'file-abc123',
    });
    expect(matchRoute('DELETE', '/v1/files/file-abc123')).toEqual({
      operation: 'files.delete',
      surface: 'openai.files',
      fileId: 'file-abc123',
    });
  });

  it('does not claim the download endpoint', () => {
    // `/files/{id}/content` is a different operation we do not model. Matching it
    // as a lookup would answer the wrong thing rather than a clean 404.
    expect(matchRoute('GET', '/v1/files/file-abc/content')).toBeNull();
  });

  it('round-trips through routeFor', () => {
    const cases: RouteMatch[] = [
      { operation: 'files.create', surface: 'openai.files' },
      { operation: 'files.list', surface: 'openai.files' },
      { operation: 'files.get', surface: 'openai.files', fileId: 'file-x' },
      { operation: 'files.delete', surface: 'openai.files', fileId: 'file-x' },
    ];
    for (const match of cases) {
      const { method, path } = routeFor(match);
      expect(matchRoute(method, path)).toEqual(match);
    }
  });
});
