import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');

/**
 * Loads a wire fixture as parsed JSON.
 *
 * Typed as `any` on purpose: fixtures are foreign wire payloads, and the whole
 * job of a dialect is to narrow them. Making tests pre-narrow would hide the
 * work being tested.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function loadFixture(dialect: string, name: string): any {
  return JSON.parse(readFileSync(join(FIXTURES, dialect, name), 'utf8'));
}
