import { describe, it, expect } from 'vitest';
import {
  HelixError,
  isHelixError,
  defaultStatusFor,
} from '../../../src/core/index.js';
import type { HelixErrorCategory } from '../../../src/core/index.js';
import { loadFixture } from '../../helpers/fixtures.js';

const ALL_CATEGORIES: HelixErrorCategory[] = [
  'auth_error',
  'permission_denied',
  'not_found',
  'rate_limit',
  'quota_exceeded',
  'content_filter',
  'invalid_request',
  'server_error',
  'timeout',
  'connection_error',
  'unknown',
];

describe('HelixError', () => {
  it('always has a numeric httpStatus, even with no HTTP response', () => {
    // This is the property that makes the error forwardable: a proxy can put it
    // on a response without inventing anything.
    for (const category of ALL_CATEGORIES) {
      const err = new HelixError({ category, message: 'x', provider: 'openai' });
      expect(err.httpStatus).toBeTypeOf('number');
      expect(err.httpStatus).toBeGreaterThanOrEqual(400);
    }
  });

  it('treats Helix as the gateway for transport failures', () => {
    // Nothing reached upstream, or upstream took too long — from the client's
    // point of view those are 502 and 504, not 500.
    expect(defaultStatusFor('connection_error')).toBe(502);
    expect(defaultStatusFor('timeout')).toBe(504);
    expect(defaultStatusFor('unknown')).toBe(500);
  });

  it("prefers the provider's real status over the category default", () => {
    const err = new HelixError({
      category: 'invalid_request',
      message: 'Unsupported parameter',
      provider: 'openai',
      httpStatus: 422,
    });
    // 422, not the 400 the category would default to.
    expect(err.httpStatus).toBe(422);
  });

  it('keeps the provider body in meta and chains the cause', () => {
    const raw = loadFixture('openai', 'rate-limit.error.json');
    const original = new Error('socket hang up');

    const err = new HelixError({
      category: 'rate_limit',
      message: raw.error.message as string,
      provider: 'openai',
      httpStatus: 429,
      requestId: 'req_abc',
      meta: raw as Record<string, unknown>,
      cause: original,
    });

    expect(err.httpStatus).toBe(429);
    expect(err.requestId).toBe('req_abc');
    expect(err.meta).toEqual(raw);
    // `cause` is the standard ES2022 field, so error-chain tooling understands it.
    expect(err.cause).toBe(original);
  });

  it('is a real Error, so stacks and message survive', () => {
    const err = new HelixError({
      category: 'server_error',
      message: 'boom',
      provider: 'gemini',
    });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('HelixError');
    expect(err.message).toBe('boom');
    expect(err.stack).toBeTruthy();
  });

  describe('retryable', () => {
    it('is true only for failures where retrying could work', () => {
      const retryable: HelixErrorCategory[] = [
        'rate_limit',
        'timeout',
        'connection_error',
        'server_error',
      ];
      for (const category of ALL_CATEGORIES) {
        const err = new HelixError({ category, message: 'x', provider: 'p' });
        expect(err.retryable).toBe(retryable.includes(category));
      }
    });

    it('separates an exhausted quota from a rate limit', () => {
      // The reason they are different categories: a rate limit is worth waiting
      // out, an exhausted quota is not.
      const rate = new HelixError({
        category: 'rate_limit',
        message: 'x',
        provider: 'p',
      });
      const quota = new HelixError({
        category: 'quota_exceeded',
        message: 'x',
        provider: 'p',
      });
      expect(rate.httpStatus).toBe(quota.httpStatus); // both 429 on the wire
      expect(rate.retryable).toBe(true);
      expect(quota.retryable).toBe(false);
    });
  });
});

describe('isHelixError', () => {
  it('accepts a HelixError and rejects everything else', () => {
    const err = new HelixError({
      category: 'unknown',
      message: 'x',
      provider: 'p',
    });
    expect(isHelixError(err)).toBe(true);

    expect(isHelixError(new Error('plain'))).toBe(false);
    expect(isHelixError(null)).toBe(false);
    expect(isHelixError(undefined)).toBe(false);
    expect(isHelixError('string')).toBe(false);
    expect(isHelixError({ category: 'auth_error' })).toBe(false);
  });

  it('recognises an error from a duplicated copy of the package', () => {
    // The scenario: Axium ends up with two copies of Helix and `instanceof`
    // fails for an error that genuinely is one. A global-registry symbol is the
    // same symbol in both copies, so the brand still matches. Simulated here by
    // an object branded without going through our class.
    const fromOtherRealm = Object.assign(new Error('cross-realm'), {
      [Symbol.for('helix.error')]: true,
      category: 'rate_limit',
      provider: 'openai',
      httpStatus: 429,
    });

    expect(isHelixError(fromOtherRealm)).toBe(true);
    expect(fromOtherRealm instanceof HelixError).toBe(false);
  });

  it('narrows the type so a catch block can read the fields', () => {
    try {
      throw new HelixError({
        category: 'auth_error',
        message: 'bad key',
        provider: 'anthropic',
      });
    } catch (err) {
      if (isHelixError(err)) {
        expect(err.category).toBe('auth_error');
        expect(err.httpStatus).toBe(401);
      } else {
        expect.unreachable('should have narrowed');
      }
    }
  });
});
