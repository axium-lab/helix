/**
 * IR events → OpenAI streaming bytes.
 *
 * The direction Axium needs to serve SSE to its own clients, and the reason
 * `encodeStream` takes the operation: **the streaming format differs per surface,
 * not just per dialect.** `chat/completions` emits `chat.completion.chunk` objects
 * terminated by `[DONE]`; `/v1/responses` emits ten named event types and no
 * sentinel. Same IR, two encodings.
 */

import type { HelixEvent, HelixFinishReason } from '../../core/index.js';
import { formatSse } from '../../transports/sse.js';
import { encodeResponsesResponse } from './response.responses.js';

/** Index offset applied when decoding; undone here. See `stream.ts`. */
const TOOL_INDEX_OFFSET = 1;

interface ChunkState {
  id: string;
  model: string;
  created: number;
}

export async function* encodeChatStream(
  events: AsyncIterable<HelixEvent>,
): AsyncIterable<Uint8Array> {
  let state: ChunkState = { id: '', model: '', created: 0 };
  let roleSent = false;

  const chunk = (choice: Record<string, unknown>): Uint8Array =>
    formatSse({
      data: JSON.stringify({
        id: state.id,
        object: 'chat.completion.chunk',
        created: state.created,
        model: state.model,
        choices: [choice],
      }),
    });

  for await (const event of events) {
    switch (event.type) {
      case 'response.start':
        state = {
          id: event.id,
          model: event.model,
          created: event.created_at ?? 0,
        };
        break;

      case 'content.start':
        // Only tool calls announce themselves on this surface: a text block has no
        // opening chunk, its first delta is the announcement.
        if (event.part.type === 'tool_call') {
          yield chunk({
            index: event.output_index,
            delta: {
              tool_calls: [
                {
                  index: event.content_index - TOOL_INDEX_OFFSET,
                  id: event.part.id,
                  type: 'function',
                  function: { name: event.part.name, arguments: '' },
                },
              ],
            },
            finish_reason: null,
          });
        }
        break;

      case 'content.delta': {
        if (!roleSent) {
          // OpenAI opens every stream with a role-only chunk, and clients rely on
          // it to know the turn has started.
          roleSent = true;
          yield chunk({
            index: event.output_index,
            delta: { role: 'assistant', content: '' },
            finish_reason: null,
          });
        }

        if (event.delta.type === 'text') {
          yield chunk({
            index: event.output_index,
            delta: { content: event.delta.text },
            finish_reason: null,
          });
        } else if (event.delta.type === 'tool_arguments') {
          yield chunk({
            index: event.output_index,
            delta: {
              tool_calls: [
                {
                  index: event.content_index - TOOL_INDEX_OFFSET,
                  function: { arguments: event.delta.partial },
                },
              ],
            },
            finish_reason: null,
          });
        }
        // Reasoning has no representation on this surface and is dropped: chat
        // completions has no field for it, and inventing one would produce a chunk
        // no client can parse.
        break;
      }

      case 'response.delta':
        if (event.finish_reason !== undefined) {
          yield chunk({
            index: 0,
            delta: {},
            finish_reason: fromFinishReason(event.finish_reason),
          });
        }
        if (event.usage !== undefined) {
          // Only sent when the client asked for it; harmless otherwise, since
          // clients ignore unknown chunks with empty choices.
          yield formatSse({
            data: JSON.stringify({
              id: state.id,
              object: 'chat.completion.chunk',
              created: state.created,
              model: state.model,
              choices: [],
              usage: {
                prompt_tokens: event.usage.input_tokens,
                completion_tokens: event.usage.output_tokens,
                total_tokens: event.usage.total_tokens,
              },
            }),
          });
        }
        break;

      case 'error':
        // A failure part-way through a stream. The status is already lost — headers
        // went out with a 200 — so the only way to tell the client is in-band.
        yield formatSse({
          data: JSON.stringify({
            error: {
              message: event.error.message,
              type: event.error.category,
              code: null,
            },
          }),
        });
        yield formatSse({ data: '[DONE]' });
        return;

      case 'response.done':
        break;

      default:
        break;
    }
  }

  yield formatSse({ data: '[DONE]' });
}

/**
 * IR events → `/v1/responses` SSE.
 *
 * Named events with a running `sequence_number`, which clients use to detect gaps.
 */
export async function* encodeResponsesStream(
  events: AsyncIterable<HelixEvent>,
): AsyncIterable<Uint8Array> {
  let sequence = 0;
  let responseId = '';
  let model = '';
  let createdAt = 0;

  const send = (type: string, payload: Record<string, unknown>): Uint8Array => {
    const frame = formatSse({
      event: type,
      data: JSON.stringify({ type, ...payload, sequence_number: sequence }),
    });
    sequence += 1;
    return frame;
  };

  /** The envelope every lifecycle event repeats. */
  const envelope = (status: string): Record<string, unknown> => ({
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status,
    model,
  });

  for await (const event of events) {
    switch (event.type) {
      case 'response.start':
        responseId = event.id;
        model = event.model;
        createdAt = event.created_at ?? 0;
        yield send('response.created', { response: envelope('in_progress') });
        break;

      case 'content.start':
        if (event.part.type === 'tool_call') {
          yield send('response.output_item.added', {
            output_index: event.output_index,
            item: {
              id: `fc_${event.part.id}`,
              type: 'function_call',
              status: 'in_progress',
              call_id: event.part.id,
              name: event.part.name,
              arguments: '',
            },
          });
        } else {
          yield send('response.content_part.added', {
            item_id: `msg_${responseId}`,
            output_index: event.output_index,
            content_index: event.content_index,
            part:
              event.part.type === 'refusal'
                ? { type: 'refusal', refusal: '' }
                : { type: 'output_text', text: '', annotations: [] },
          });
        }
        break;

      case 'content.delta':
        switch (event.delta.type) {
          case 'text':
            yield send('response.output_text.delta', {
              item_id: `msg_${responseId}`,
              output_index: event.output_index,
              content_index: event.content_index,
              delta: event.delta.text,
            });
            break;
          case 'tool_arguments':
            yield send('response.function_call_arguments.delta', {
              item_id: `fc_${event.output_index}`,
              output_index: event.output_index,
              delta: event.delta.partial,
            });
            break;
          case 'reasoning':
            // Unlike chat/completions, this surface can carry it.
            yield send('response.reasoning_summary_text.delta', {
              item_id: `rs_${responseId}`,
              output_index: event.output_index,
              content_index: event.content_index,
              delta: event.delta.text,
            });
            break;
        }
        break;

      case 'content.stop':
        yield send('response.content_part.done', {
          item_id: `msg_${responseId}`,
          output_index: event.output_index,
          content_index: event.content_index,
        });
        break;

      case 'response.done': {
        const status =
          event.response.status === 'incomplete' ? 'incomplete' : 'completed';
        // Built by the non-streaming encoder rather than by hand: the terminal
        // event carries the *whole* response, `output` items included, and a
        // client re-reading it rebuilds the text from those items — not from
        // `output_text`. Assembling it here separately meant omitting `output` and
        // producing a stream that decoded back to an empty answer.
        yield send(`response.${status}`, {
          response: encodeResponsesResponse(event.response).body,
        });
        return;
      }

      case 'error':
        yield send('response.failed', {
          response: {
            ...envelope('failed'),
            error: {
              code: event.error.category,
              message: event.error.message,
            },
          },
        });
        return;

      default:
        // response.delta carries metadata that this surface reports only inside
        // the terminal event, so there is nothing to emit for it.
        break;
    }
  }
}

function fromFinishReason(reason: HelixFinishReason): string {
  switch (reason) {
    case 'max_tokens':
    case 'context_window_exceeded':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'stop';
  }
}
