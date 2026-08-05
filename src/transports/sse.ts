/**
 * Server-Sent Events framing.
 *
 * Lives in `transports/` rather than in a dialect on purpose: **splitting a byte
 * stream into frames is generic HTTP work, interpreting each frame is dialect
 * work.** All three providers stream over SSE, so putting this in a dialect would
 * mean writing the same parser three times — and getting the awkward parts (UTF-8
 * split across chunks, multi-line `data:`) wrong in three places instead of one.
 *
 * What stays out of here is meaning. `data: [DONE]` is an OpenAI convention, not
 * part of SSE, so this yields it as an ordinary frame and lets the dialect decide.
 */

/**
 * One SSE event.
 *
 * `event` matters for Anthropic, which names its frames (`message_start`,
 * `content_block_delta`). OpenAI and Gemini only ever send `data:`, so it is
 * absent for them — which is itself the reason it cannot be required.
 */
export interface SseFrame {
  event?: string;
  data: string;
  id?: string;
  /** Reconnection hint. Parsed for completeness; nothing uses it yet. */
  retry?: number;
}

/**
 * Serialises one SSE frame.
 *
 * The inverse of `parseSse`, and it lives here for the same reason: framing is
 * generic HTTP work. What each frame *means* stays with the dialect — this only
 * knows how to put a field on the wire.
 *
 * Multi-line data is split across repeated `data:` lines, as the spec requires. A
 * raw newline inside a single `data:` line would terminate the field early and
 * silently truncate everything after it.
 */
export function formatSse(frame: SseFrame): Uint8Array {
  const lines: string[] = [];

  if (frame.event !== undefined) lines.push(`event: ${frame.event}`);
  if (frame.id !== undefined) lines.push(`id: ${frame.id}`);
  if (frame.retry !== undefined) lines.push(`retry: ${frame.retry}`);

  for (const line of frame.data.split('\n')) lines.push(`data: ${line}`);

  // The blank line is the frame terminator, hence the double newline.
  return new TextEncoder().encode(`${lines.join('\n')}\n\n`);
}

/**
 * Parses a byte stream into SSE frames.
 *
 * Two details that are easy to get wrong and are handled here once:
 *
 * - **UTF-8 across chunk boundaries.** A multi-byte character can be split between
 *   two network chunks, so decoding must be incremental (`stream: true`) rather
 *   than per-chunk. Decoding each chunk independently corrupts non-ASCII text at
 *   random boundaries — which in practice means accented characters and emoji
 *   break only under load.
 * - **Multi-line `data:`.** The spec allows several `data:` lines per event, joined
 *   with newlines. Providers use this for text containing line breaks.
 */
export async function* parseSse(
  chunks: AsyncIterable<Uint8Array>,
): AsyncIterable<SseFrame> {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  for await (const chunk of chunks) {
    buffer += decoder.decode(chunk, { stream: true });

    for (;;) {
      const boundary = findBoundary(buffer);
      if (boundary === null) break;

      const block = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary.length);

      const frame = parseBlock(block);
      if (frame) yield frame;
    }
  }

  // Flush any bytes the decoder was holding, then emit a trailing frame if the
  // stream ended without a final blank line. Providers do this when a connection
  // closes cleanly right after the last event.
  buffer += decoder.decode();
  const trailing = parseBlock(buffer);
  if (trailing) yield trailing;
}

/**
 * Finds the end of an event.
 *
 * Both `\n\n` and `\r\n\r\n` are legal, and a provider behind a proxy that
 * normalises line endings can produce either.
 */
function findBoundary(buffer: string): { index: number; length: number } | null {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');

  if (lf === -1 && crlf === -1) return null;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    return { index: crlf, length: 4 };
  }
  return { index: lf, length: 2 };
}

function parseBlock(block: string): SseFrame | null {
  const trimmed = block.trim();
  if (trimmed === '') return null;

  const dataLines: string[] = [];
  let event: string | undefined;
  let id: string | undefined;
  let retry: number | undefined;

  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    // A line starting with a colon is a comment — used as a keep-alive.
    if (line === '' || line.startsWith(':')) continue;

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    // The spec strips exactly one leading space after the colon, no more.
    const rawValue = colon === -1 ? '' : line.slice(colon + 1);
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;

    switch (field) {
      case 'data':
        dataLines.push(value);
        break;
      case 'event':
        event = value;
        break;
      case 'id':
        id = value;
        break;
      case 'retry': {
        const parsed = Number.parseInt(value, 10);
        if (!Number.isNaN(parsed)) retry = parsed;
        break;
      }
      default:
        // Unknown fields are ignored, per the spec.
        break;
    }
  }

  if (dataLines.length === 0 && event === undefined) return null;

  return {
    data: dataLines.join('\n'),
    ...(event !== undefined && { event }),
    ...(id !== undefined && { id }),
    ...(retry !== undefined && { retry }),
  };
}
