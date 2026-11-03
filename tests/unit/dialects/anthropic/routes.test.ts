import { describe, it, expect } from 'vitest';
import { matchRoute, routeFor } from '../../../../src/dialects/anthropic/routes.js';

/**
 * Path ↔ operation for the Anthropic wire.
 *
 * One generation surface, so the interesting cases are the ones deliberately
 * *not* matched: token counting, batches and file downloads have no IR
 * operation, and claiming one would promise a translation that does not exist.
 */

describe('anthropic routes — inbound', () => {
  it('recognises the Messages route with and without the version prefix', () => {
    expect(matchRoute('POST', '/v1/messages')).toEqual({
      operation: 'responses.create',
      surface: 'anthropic.messages',
    });
    expect(matchRoute('POST', '/messages')).toEqual({
      operation: 'responses.create',
      surface: 'anthropic.messages',
    });
    expect(matchRoute('POST', '/v1/messages/')).toMatchObject({
      operation: 'responses.create',
    });
  });

  it('recognises the Vertex surface: model and verb in the path', () => {
    expect(matchRoute('POST', '/v1/models/claude-haiku-5-5:rawPredict')).toEqual({
      operation: 'responses.create',
      surface: 'anthropic.vertex',
      model: 'claude-haiku-5-5',
      stream: false,
    });
    expect(matchRoute('POST', '/v1/models/claude-haiku-5-5:streamRawPredict')).toEqual({
      operation: 'responses.create',
      surface: 'anthropic.vertex',
      model: 'claude-haiku-5-5',
      stream: true,
    });
    // A snapshot id, URL-encoded or not: the colon splits on the last one.
    expect(matchRoute('POST', '/v1/models/claude-haiku-4-5%4020251001:rawPredict')).toMatchObject({
      model: 'claude-haiku-4-5@20251001',
    });
    expect(matchRoute('POST', '/v1/models/claude-haiku-4-5@20251001:rawPredict')).toMatchObject({
      model: 'claude-haiku-4-5@20251001',
    });
    // Other Google verbs are not this surface.
    expect(matchRoute('POST', '/v1/models/claude-haiku-5-5:generateContent')).toBeNull();
    expect(matchRoute('POST', '/v1/models/claude-haiku-5-5')).toBeNull();
    expect(matchRoute('POST', '/v1/models/:rawPredict')).toBeNull();
    expect(matchRoute('GET', '/v1/models/claude-haiku-5-5:rawPredict')).toMatchObject({
      operation: 'models.get',
    });
  });

  it('recognises models and files', () => {
    expect(matchRoute('GET', '/v1/models')).toMatchObject({ operation: 'models.list' });
    expect(matchRoute('GET', '/v1/models/claude-opus-5-5')).toEqual({
      operation: 'models.get',
      surface: 'anthropic.models',
      model: 'claude-opus-5-5',
    });
    expect(matchRoute('POST', '/v1/files')).toMatchObject({ operation: 'files.create' });
    expect(matchRoute('GET', '/v1/files')).toMatchObject({ operation: 'files.list' });
    expect(matchRoute('GET', '/v1/files/file_abc')).toEqual({
      operation: 'files.get',
      surface: 'anthropic.files',
      fileId: 'file_abc',
    });
    expect(matchRoute('DELETE', '/v1/files/file_abc')).toMatchObject({
      operation: 'files.delete',
      fileId: 'file_abc',
    });
  });

  it('ignores the query string', () => {
    expect(matchRoute('GET', '/v1/models?limit=5')).toMatchObject({
      operation: 'models.list',
    });
  });

  it('does not claim the endpoints it cannot translate', () => {
    expect(matchRoute('POST', '/v1/messages/count_tokens')).toBeNull();
    expect(matchRoute('POST', '/v1/messages/batches')).toBeNull();
    expect(matchRoute('GET', '/v1/files/file_abc/content')).toBeNull();
    expect(matchRoute('GET', '/v1/messages')).toBeNull();
    expect(matchRoute('PUT', '/v1/messages')).toBeNull();
  });
});

describe('anthropic routes — outbound', () => {
  it('is the inverse of matchRoute', () => {
    const specs = [
      { operation: 'responses.create', surface: 'anthropic.messages' },
      { operation: 'responses.create', surface: 'anthropic.vertex', model: 'claude-haiku-5-5', stream: false },
      { operation: 'responses.create', surface: 'anthropic.vertex', model: 'claude-haiku-4-5@20251001', stream: true },
      { operation: 'models.list', surface: 'anthropic.models' },
      { operation: 'models.get', surface: 'anthropic.models', model: 'claude-opus-5-5' },
      { operation: 'files.create', surface: 'anthropic.files' },
      { operation: 'files.list', surface: 'anthropic.files' },
      { operation: 'files.get', surface: 'anthropic.files', fileId: 'file_1' },
      { operation: 'files.delete', surface: 'anthropic.files', fileId: 'file_1' },
    ] as const;

    for (const spec of specs) {
      const { method, path } = routeFor(spec);
      expect(path.startsWith('/v1/')).toBe(true);
      expect(matchRoute(method, path)).toEqual(spec);
    }
  });
});
