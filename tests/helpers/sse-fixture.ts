import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');

/**
 * Replays a captured SSE stream as bytes.
 *
 * `chunkSize` splits the payload at arbitrary byte offsets, which is what a real
 * network does — frame boundaries have nothing to do with packet boundaries.
 * Feeding the whole file as one chunk would let a parser that ignores buffering
 * pass, so the default deliberately does not.
 */
export function sseFixture(
  dialect: string,
  name: string,
  chunkSize = 64,
): AsyncIterable<Uint8Array> {
  const bytes = new TextEncoder().encode(
    readFileSync(join(FIXTURES, dialect, name), 'utf8'),
  );

  return (async function* () {
    for (let i = 0; i < bytes.length; i += chunkSize) {
      yield bytes.slice(i, i + chunkSize);
    }
  })();
}

/** Builds a stream from literal SSE text, for cases no capture covers. */
export function sseOf(text: string, chunkSize = 64): AsyncIterable<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return (async function* () {
    for (let i = 0; i < bytes.length; i += chunkSize) {
      yield bytes.slice(i, i + chunkSize);
    }
  })();
}
