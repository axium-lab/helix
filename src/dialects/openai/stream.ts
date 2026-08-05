/**
 * OpenAI streaming → IR events.
 *
 * The two surfaces diverge more here than anywhere else, and in opposite
 * directions:
 *
 * - **`chat/completions`** sends flat chunks with `choices[].delta` and **no block
 *   boundaries at all**. Nothing marks where a piece of content begins or ends, so
 *   this file synthesises `content.start` and `content.stop` by watching which
 *   indices have been seen.
 * - **`/v1/responses`** sends named, typed SSE events that already carry
 *   `output_index`, `content_index` and explicit `.added` / `.done` markers. It
 *   maps almost one to one — and its final `response.completed` carries the whole
 *   response, so the terminal event comes from the provider rather than from our
 *   accumulator.
 *
 * The event sequence was captured from a live server; see
 * `tests/fixtures/openai/*-stream.sse.txt`.
 */

import { ResponseAccumulator } from '../../core/index.js';
import type {
  DecodedRequest,
  HelixEvent,
  HelixFinishReason,
  OutputContentPart,
} from '../../core/index.js';
import { parseSse } from '../../transports/sse.js';
import { decodeResponsesResponse } from './response.responses.js';
import { PROVIDER } from './shared.js';

/** OpenAI's terminator on the chat surface. Not part of SSE. */
const DONE = '[DONE]';

/**
 * Text lives at content index 0 and tool calls follow it.
 *
 * OpenAI numbers tool calls from 0 within their own array, so they would collide
 * with text. Offsetting by one keeps a single flat index space, which is what
 * `HelixEvent` uses.
 */
const TOOL_INDEX_OFFSET = 1;

export async function* decodeChatStream(
  chunks: AsyncIterable<Uint8Array>,
  op: DecodedRequest,
): AsyncIterable<HelixEvent> {
  const model = op.operation === 'responses.create' ? op.request.model : '';
  const accumulator = new ResponseAccumulator(PROVIDER);

  /** Indices already opened, so `content.start` is emitted exactly once each. */
  const opened = new Set<number>();
  let started = false;

  const open = function* (
    index: number,
    part: OutputContentPart,
  ): Generator<HelixEvent> {
    if (opened.has(index)) return;
    opened.add(index);
    const event: HelixEvent = {
      type: 'content.start',
      output_index: 0,
      content_index: index,
      part,
    };
    accumulator.push(event);
    yield event;
  };

  const emit = function* (event: HelixEvent): Generator<HelixEvent> {
    accumulator.push(event);
    yield event;
  };

  for await (const frame of parseSse(chunks)) {
    if (frame.data === DONE) break;

    const chunk = safeParse(frame.data);
    if (!chunk) continue;

    if (!started) {
      started = true;
      yield* emit({
        type: 'response.start',
        id: str(chunk.id),
        model: str(chunk.model) || model,
        created_at: typeof chunk.created === 'number' ? chunk.created : null,
      });
    }

    // A usage-only chunk arrives last when `stream_options.include_usage` was set,
    // with an empty `choices` array.
    const usage = chunk.usage as Record<string, unknown> | undefined;
    if (usage) {
      yield* emit({
        type: 'response.delta',
        usage: {
          input_tokens: num(usage.prompt_tokens),
          output_tokens: num(usage.completion_tokens),
          total_tokens: num(usage.total_tokens),
        },
      });
    }

    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const entry of choices) {
      if (typeof entry !== 'object' || entry === null) continue;
      const choice = entry as Record<string, unknown>;
      const delta = choice.delta as Record<string, unknown> | undefined;

      if (typeof delta?.content === 'string' && delta.content !== '') {
        yield* open(0, { type: 'output_text', text: '' });
        yield* emit({
          type: 'content.delta',
          output_index: 0,
          content_index: 0,
          delta: { type: 'text', text: delta.content },
        });
      }

      for (const call of asArray(delta?.tool_calls)) {
        const index = num(call.index) + TOOL_INDEX_OFFSET;
        const fn = call.function as Record<string, unknown> | undefined;

        // The first chunk of a call carries id and name; later ones carry only
        // argument fragments.
        if (typeof call.id === 'string') {
          yield* open(index, {
            type: 'tool_call',
            id: call.id,
            name: str(fn?.name),
            arguments: {},
          });
        }

        if (typeof fn?.arguments === 'string' && fn.arguments !== '') {
          yield* open(index, {
            type: 'tool_call',
            id: '',
            name: str(fn.name),
            arguments: {},
          });
          yield* emit({
            type: 'content.delta',
            output_index: 0,
            content_index: index,
            delta: { type: 'tool_arguments', partial: fn.arguments },
          });
        }
      }

      if (typeof choice.finish_reason === 'string') {
        // Close every open block before reporting why generation stopped, so the
        // accumulator parses buffered tool arguments first.
        for (const index of [...opened].sort((a, b) => a - b)) {
          yield* emit({
            type: 'content.stop',
            output_index: 0,
            content_index: index,
          });
        }

        yield* emit({
          type: 'response.delta',
          finish_reason: toFinishReason(
            choice.finish_reason,
            opened.size > 0 && [...opened].some((i) => i >= TOOL_INDEX_OFFSET),
          ),
        });
      }
    }
  }

  yield { type: 'response.done', response: accumulator.build() };
}

/**
 * `/v1/responses` events → IR events.
 *
 * Boundaries are explicit here, so nothing is synthesised. The mapping ignores
 * several events on purpose: `response.in_progress` repeats `response.created`,
 * and `*.done` events for text duplicate the `content_part.done` that follows.
 */
export async function* decodeResponsesStream(
  chunks: AsyncIterable<Uint8Array>,
  op: DecodedRequest,
): AsyncIterable<HelixEvent> {
  const model = op.operation === 'responses.create' ? op.request.model : '';
  const accumulator = new ResponseAccumulator(PROVIDER);

  const emit = function* (event: HelixEvent): Generator<HelixEvent> {
    accumulator.push(event);
    yield event;
  };

  for await (const frame of parseSse(chunks)) {
    const event = safeParse(frame.data);
    if (!event) continue;

    // The payload repeats the SSE event name, and is the more reliable of the two:
    // a proxy may drop the `event:` line, but never the body.
    const type = str(event.type) || frame.event || '';

    switch (type) {
      case 'response.created': {
        const response = event.response as Record<string, unknown> | undefined;
        yield* emit({
          type: 'response.start',
          id: str(response?.id),
          model: str(response?.model) || model,
          created_at:
            typeof response?.created_at === 'number' ? response.created_at : null,
        });
        break;
      }

      case 'response.output_item.added': {
        const item = event.item as Record<string, unknown> | undefined;
        // Only tool calls open a block here; a message opens one per content part.
        if (item?.type === 'function_call') {
          yield* emit({
            type: 'content.start',
            output_index: num(event.output_index),
            content_index: 0,
            part: {
              type: 'tool_call',
              id: str(item.call_id) || str(item.id),
              name: str(item.name),
              arguments: {},
            },
          });
        }
        break;
      }

      case 'response.content_part.added': {
        const part = event.part as Record<string, unknown> | undefined;
        yield* emit({
          type: 'content.start',
          output_index: num(event.output_index),
          content_index: num(event.content_index),
          part:
            part?.type === 'refusal'
              ? { type: 'refusal', refusal: '' }
              : { type: 'output_text', text: '' },
        });
        break;
      }

      case 'response.output_text.delta':
        yield* emit({
          type: 'content.delta',
          output_index: num(event.output_index),
          content_index: num(event.content_index),
          delta: { type: 'text', text: str(event.delta) },
        });
        break;

      case 'response.function_call_arguments.delta':
        yield* emit({
          type: 'content.delta',
          output_index: num(event.output_index),
          content_index: 0,
          delta: { type: 'tool_arguments', partial: str(event.delta) },
        });
        break;

      case 'response.reasoning_summary_text.delta':
        yield* emit({
          type: 'content.delta',
          output_index: num(event.output_index),
          content_index: num(event.content_index),
          delta: { type: 'reasoning', text: str(event.delta) },
        });
        break;

      case 'response.content_part.done':
        yield* emit({
          type: 'content.stop',
          output_index: num(event.output_index),
          content_index: num(event.content_index),
        });
        break;

      case 'response.output_item.done': {
        const item = event.item as Record<string, unknown> | undefined;
        if (item?.type === 'function_call') {
          yield* emit({
            type: 'content.stop',
            output_index: num(event.output_index),
            content_index: 0,
          });
        }
        break;
      }

      case 'response.completed':
      case 'response.incomplete':
      case 'response.failed': {
        // The provider hands over the finished response, so the terminal event is
        // authoritative rather than reconstructed — the one place a dialect knows
        // more than its own event stream.
        const response = decodeResponsesResponse({
          status: 200,
          body: event.response,
        });
        yield {
          type: 'response.delta',
          ...(response.finish_reason !== null && {
            finish_reason: response.finish_reason,
          }),
          usage: response.usage,
        };
        yield { type: 'response.done', response };
        return;
      }

      default:
        // response.in_progress, response.output_text.done and friends: either
        // duplicates of an event already handled, or progress noise.
        break;
    }
  }

  // The stream ended without a terminal event — a dropped connection. Hand over
  // what was assembled rather than nothing.
  yield { type: 'response.done', response: accumulator.build() };
}

function toFinishReason(
  reason: string,
  hasToolCall: boolean,
): HelixFinishReason {
  // Same rule as the non-streaming decoder: the parts win over the field, because
  // Gemini reports the identical event as `STOP`.
  if (hasToolCall) return 'tool_use';
  switch (reason) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'end_turn';
  }
}

function safeParse(data: string): Record<string, unknown> | null {
  if (data === '') return null;
  try {
    const parsed: unknown = JSON.parse(data);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (v): v is Record<string, unknown> => typeof v === 'object' && v !== null,
      )
    : [];
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}
