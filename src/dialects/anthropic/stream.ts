/**
 * Anthropic streaming → IR events.
 *
 * The easiest of the three, because the IR's event model **is** this wire's:
 * `content_block_start` / `_delta` / `_stop` map one to one onto
 * `content.start` / `content.delta` / `content.stop`, and `message_delta`
 * carries the terminal metadata the IR's `response.delta` was designed for.
 *
 * Three things need a hand:
 *
 * - **`input_tokens` arrives first, `output_tokens` last.** `message_start`
 *   carries the prompt count, `message_delta` the completion count (and, on
 *   newer servers, the prompt count again). They are merged into one usage.
 * - **A thinking block's `signature` comes as its own delta**, and `HelixDelta`
 *   has no arm for it. It is held aside and stitched onto the assembled
 *   response, so `response.done` carries it even though the events do not.
 * - **A refusal has no text block**, only `stop_details`. When it comes with an
 *   explanation, a refusal part is synthesised so the IR has somewhere to put it.
 *
 * The sequence below was captured from llm-mock; see
 * `tests/fixtures/anthropic/stream.sse.txt`.
 */

import { HelixError, ResponseAccumulator } from '../../core/index.js';
import type {
  DecodedRequest,
  HelixEvent,
  HelixUsage,
} from '../../core/index.js';
import { parseSse } from '../../transports/sse.js';
import { decodeContentBlock, toFinishReason, toStatus } from './response.js';
import { PROVIDER, num, record, str } from './shared.js';
import { decodeMessagesUsage } from './usage.js';

export async function* decodeMessagesStream(
  chunks: AsyncIterable<Uint8Array>,
  op: DecodedRequest,
): AsyncIterable<HelixEvent> {
  const model = op.operation === 'responses.create' ? op.request.model : '';
  const accumulator = new ResponseAccumulator(PROVIDER);

  /** Indices that opened a block the IR can carry. Others are skipped wholesale. */
  const opened = new Set<number>();
  /** Signatures by block index, stitched on at the end. */
  const signatures = new Map<number, string>();
  let highestIndex = -1;
  let startUsage: HelixUsage | undefined;
  let stopReason: string | undefined;

  const emit = function* (event: HelixEvent): Generator<HelixEvent> {
    accumulator.push(event);
    yield event;
  };

  for await (const frame of parseSse(chunks)) {
    const event = safeParse(frame.data);
    if (!event) continue;

    // The payload repeats the SSE event name and is the more reliable of the two:
    // a proxy may drop the `event:` line, never the body.
    const type = str(event.type) || frame.event || '';

    switch (type) {
      case 'message_start': {
        const message = record(event.message);
        startUsage = decodeMessagesUsage(message?.usage);
        yield* emit({
          type: 'response.start',
          id: str(message?.id),
          model: str(message?.model) || model,
          created_at: null,
        });
        break;
      }

      case 'content_block_start': {
        const index = num(event.index);
        const part = decodeContentBlock(event.content_block);
        // Server tool blocks have no IR arm; their deltas are ignored below.
        if (!part) break;
        opened.add(index);
        highestIndex = Math.max(highestIndex, index);
        yield* emit({
          type: 'content.start',
          output_index: 0,
          content_index: index,
          part,
        });
        break;
      }

      case 'content_block_delta': {
        const index = num(event.index);
        if (!opened.has(index)) break;
        const delta = record(event.delta);
        if (!delta) break;

        switch (delta.type) {
          case 'text_delta':
            yield* emit({
              type: 'content.delta',
              output_index: 0,
              content_index: index,
              delta: { type: 'text', text: str(delta.text) },
            });
            break;
          case 'input_json_delta':
            yield* emit({
              type: 'content.delta',
              output_index: 0,
              content_index: index,
              delta: { type: 'tool_arguments', partial: str(delta.partial_json) },
            });
            break;
          case 'thinking_delta':
            yield* emit({
              type: 'content.delta',
              output_index: 0,
              content_index: index,
              delta: { type: 'reasoning', text: str(delta.thinking) },
            });
            break;
          case 'signature_delta':
            // Not text, so not a delta the IR can carry: held for the end.
            signatures.set(index, str(delta.signature));
            break;
          default:
            // `citations_delta` and anything newer: no IR representation.
            break;
        }
        break;
      }

      case 'content_block_stop': {
        const index = num(event.index);
        if (!opened.has(index)) break;
        yield* emit({ type: 'content.stop', output_index: 0, content_index: index });
        break;
      }

      case 'message_delta': {
        const delta = record(event.delta);
        if (typeof delta?.stop_reason === 'string') stopReason = delta.stop_reason;

        // A refusal with words gets a part of its own, as on the non-streaming
        // path, so the client sees why generation stopped.
        const explanation = record(delta?.stop_details)?.explanation;
        if (stopReason === 'refusal' && typeof explanation === 'string' && explanation !== '') {
          const index = highestIndex + 1;
          highestIndex = index;
          yield* emit({
            type: 'content.start',
            output_index: 0,
            content_index: index,
            part: { type: 'refusal', refusal: explanation },
          });
          yield* emit({ type: 'content.stop', output_index: 0, content_index: index });
        }

        const usage = mergeUsage(startUsage, decodeMessagesUsage(event.usage));
        const hasToolCall = accumulator
          .build()
          .output.some((item) => item.content.some((p) => p.type === 'tool_call'));
        const finish = toFinishReason(stopReason, hasToolCall);

        yield* emit({
          type: 'response.delta',
          ...(finish !== null && { finish_reason: finish }),
          ...(usage !== undefined && { usage }),
        });
        break;
      }

      case 'message_stop':
        yield { type: 'response.done', response: finish() };
        return;

      case 'error': {
        // Already past the 200: the only way the server can fail now is in-band.
        const error = record(event.error);
        const failure = new HelixError({
          category: error?.type === 'overloaded_error' ? 'server_error' : 'server_error',
          message: str(error?.message) || 'The stream failed.',
          provider: PROVIDER,
          httpStatus: error?.type === 'overloaded_error' ? 529 : 500,
          meta: event,
        });
        yield { type: 'error', error: failure };
        return;
      }

      default:
        // `ping`, and whatever Anthropic adds next.
        break;
    }
  }

  // The stream ended without `message_stop` — a dropped connection. Hand over what
  // was assembled rather than nothing.
  yield { type: 'response.done', response: finish() };

  /** The assembled response, with the two things the events could not carry. */
  function finish() {
    const response = accumulator.build();
    for (const item of response.output) {
      for (const [index, part] of item.content.entries()) {
        const signature = signatures.get(index);
        if (signature !== undefined && part.type === 'reasoning') {
          part.signature = signature;
        }
      }
    }
    if (stopReason !== undefined) response.status = toStatus(stopReason);
    return response;
  }
}

/**
 * `message_start` reports the prompt; `message_delta` the completion, and on
 * newer servers the prompt again. Whichever side reported a count wins for that
 * side, and the delta's is preferred when both did, since it is cumulative.
 */
function mergeUsage(
  start: HelixUsage | undefined,
  delta: HelixUsage | undefined,
): HelixUsage | undefined {
  if (!start) return delta;
  if (!delta) return start;

  const input = delta.input_tokens > 0 ? delta.input_tokens : start.input_tokens;
  const output = delta.output_tokens > 0 ? delta.output_tokens : start.output_tokens;
  const out: HelixUsage = {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
  };
  const details = delta.input_tokens_details ?? start.input_tokens_details;
  if (details !== undefined) out.input_tokens_details = details;
  const outputDetails = delta.output_tokens_details ?? start.output_tokens_details;
  if (outputDetails !== undefined) out.output_tokens_details = outputDetails;
  return out;
}

function safeParse(data: string): Record<string, unknown> | null {
  if (data === '') return null;
  try {
    return record(JSON.parse(data));
  } catch {
    return null;
  }
}
