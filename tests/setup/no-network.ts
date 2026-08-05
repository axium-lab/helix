import { beforeEach, afterEach, expect } from 'vitest';

/**
 * Makes a unit test that reaches the network fail loudly.
 *
 * Three tests did this by accident over the course of the project: they built a
 * `Helix` without a `fetchImpl` and quietly called `api.openai.com` on every run.
 * Each one passed — for the wrong reason, since the assertion was that something
 * threw, and an auth failure throws just as well as a missing implementation.
 *
 * That is the real damage: not the stray request, but a test that appears to check
 * behaviour while checking connectivity. It also makes `test:unit` slow and
 * dependent on being online.
 *
 * Only `tests/unit/` is guarded. The mock and integration tiers exist to make real
 * requests.
 */

const realFetch = globalThis.fetch;

function isUnitTest(): boolean {
  const path = expect.getState().testPath ?? '';
  return path.includes('/tests/unit/');
}

beforeEach(() => {
  if (!isUnitTest()) return;

  globalThis.fetch = ((input: unknown) => {
    const target = typeof input === 'string' ? input : String(input);
    throw new Error(
      `Network access from a unit test: ${target}\n` +
        'Pass `fetchImpl` to the transport, or move this test to tests/mock/.',
    );
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});
