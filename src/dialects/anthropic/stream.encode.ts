/**
 * IR events → Anthropic streaming bytes.
 *
 * The direction Axium needs to answer a Claude SDK client over SSE. Named
 * events, one block index space, and a single `message_delta` carrying both the
 * stop reason and the final usage — so the IR's `response.delta` events are
 * buffered and written out once, when `response.done` arrives with the
 * authoritative values.
 *
 * What this surface cannot say: a second choice (`output_index > 0` is dropped),
 * a thinking block's `signature` (the IR events never carried it), and a
 * refusal's text (reported as `stop_details.explanation` instead of content).
 */

import type { HelixEvent, HelixFinishReason } from '../../core/index.js';
import { formatSse } from '../../transports/sse.js';
import { fromFinishReason } from './response.js';
import { encodeMessagesUsage } from './usage.js';

export async function* encodeMessagesStream(
  events: AsyncIterable<HelixEvent>,
): AsyncIterable<Uint8Array> {
  let id = '';
  let model = '';
  let finishReason: HelixFinishReason | undefined;
  let refusal: string | undefined;
  let sawToolCall = false;

  const send = (type: string, payload: Record<string, unknown>): Uint8Array =>
    formatSse({ event: type, data: JSON.stringify({ type, ...payload }) });

  for await (const event of events) {
    switch (event.type) {
      case 'response.start':
        id = event.id;
        model = event.model;
        yield send('message_start', {
          message: {
            id,
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            // The prompt count is not known yet; `message_delta` reports it.
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        });
        break;

      case 'content.start': {
        if (event.output_index !== 0) break;
        if (event.part.type === 'refusal') {
          refusal = event.part.refusal;
          break;
        }
        if (event.part.type === 'tool_call') sawToolCall = true;
        yield send('content_block_start', {
          index: event.content_index,
          content_block: openingBlock(event.part),
        });
        break;
      }

      case 'content.delta': {
        if (event.output_index !== 0) break;
        const delta =
          event.delta.type === 'text'
            ? { type: 'text_delta', text: event.delta.text }
            : event.delta.type === 'tool_arguments'
              ? { type: 'input_json_delta', partial_json: event.delta.partial }
              : { type: 'thinking_delta', thinking: event.delta.text };
        yield send('content_block_delta', { index: event.content_index, delta });
        break;
      }

      case 'content.stop':
        if (event.output_index !== 0) break;
        yield send('content_block_stop', { index: event.content_index });
        break;

      case 'response.delta':
        if (event.finish_reason !== undefined) finishReason = event.finish_reason;
        break;

      case 'response.done': {
        const stopReason = fromFinishReason(
          event.response.finish_reason ?? finishReason ?? null,
          sawToolCall,
        );
        yield send('message_delta', {
          delta: {
            stop_reason: stopReason,
            stop_sequence: null,
            stop_details:
              stopReason === 'refusal'
                ? { type: 'refusal', category: null, explanation: refusal ?? null }
                : null,
          },
          usage: encodeMessagesUsage(event.response.usage),
        });
        yield send('message_stop', {});
        return;
      }

      case 'error':
        yield send('error', {
          error: { type: errorType(event.error.httpStatus), message: event.error.message },
        });
        return;

      default:
        break;
    }
  }
}

function openingBlock(part: Extract<HelixEvent, { type: 'content.start' }>['part']): Record<string, unknown> {
  switch (part.type) {
    case 'tool_call':
      return { type: 'tool_use', id: part.id, name: part.name, input: {} };
    case 'reasoning':
      return { type: 'thinking', thinking: '', signature: '' };
    case 'output_text':
    case 'refusal':
      return { type: 'text', text: '' };
  }
}

function errorType(status: number): string {
  if (status === 529) return 'overloaded_error';
  if (status === 429) return 'rate_limit_error';
  return 'api_error';
}
