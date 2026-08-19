/**
 * IR events → Interactions streaming bytes.
 *
 * The easy direction, and the mirror image of `stream.encode.ts`'s difficulty.
 * There, tool calls had to be **buffered** until their block closed, because the
 * IR streams argument text in fragments and `generateContent` needs a complete
 * `args` object in one frame. Here the wire wants fragments too
 * (`arguments_delta`), so each one goes straight out and nothing is held back.
 *
 * This surface also has real lifecycle events, so unlike `generateContent` — where
 * `response.start` had no frame to emit into and the finish reason had to ride on
 * a content frame with empty parts — every IR event maps to a named event:
 *
 * ```
 *  response.start  →  interaction.created
 *  content.start   →  step.start
 *  content.delta   →  step.delta
 *  content.stop    →  step.stop
 *  response.done   →  interaction.completed
 *  error           →  error
 * ```
 *
 * The interaction envelope is rebuilt on the terminal event because the wire
 * repeats it there, and a client reading only `interaction.completed` must still
 * get a usable resource.
 */

import type {
  HelixEvent,
  HelixResponseStatus,
  HelixUsage,
} from '../../core/index.js';
import { formatSse } from '../../transports/sse.js';

export async function* encodeInteractionsStream(
  events: AsyncIterable<HelixEvent>,
): AsyncIterable<Uint8Array> {
  let id = '';
  let model = '';
  let created: string | null = null;

  /**
   * IR content index → the step index we published for it.
   *
   * The IR's indices are already dense and ordered, so this is close to an
   * identity map — but it is kept explicit so a decoder that skipped a block
   * cannot make the published indices non-contiguous.
   */
  const steps = new Map<number, number>();
  let nextStep = 0;

  const send = (event: Record<string, unknown>): Uint8Array =>
    formatSse({ data: JSON.stringify(event) });

  const interaction = (
    status: string,
    usage: HelixUsage | undefined,
    stepList: unknown[] = [],
  ): Record<string, unknown> => ({
    id,
    object: 'interaction',
    status,
    ...(model !== '' && { model }),
    ...(created !== null && { created, updated: created }),
    steps: stepList,
    ...(usage !== undefined && { usage: encodeUsage(usage) }),
  });

  let lastUsage: HelixUsage | undefined;
  let lastStatus: HelixResponseStatus = 'completed';
  let sawToolCall = false;

  for await (const event of events) {
    switch (event.type) {
      case 'response.start': {
        id = event.id;
        model = event.model;
        created =
          event.created_at !== null
            ? `${new Date(event.created_at * 1000).toISOString().slice(0, 19)}Z`
            : null;

        yield send({
          event_type: 'interaction.created',
          // `in_progress` rather than the eventual status: this is emitted before
          // any content exists.
          interaction: interaction('in_progress', undefined),
        });
        break;
      }

      case 'content.start': {
        const stepIndex = nextStep;
        nextStep += 1;
        steps.set(event.content_index, stepIndex);

        if (event.part.type === 'tool_call') sawToolCall = true;

        yield send({
          event_type: 'step.start',
          index: stepIndex,
          // The kind is announced up front, which is what lets a reader allocate
          // before the first delta arrives.
          step: stepShellFor(event.part),
        });
        break;
      }

      case 'content.delta': {
        const stepIndex = steps.get(event.content_index);
        if (stepIndex === undefined) break;

        const delta = encodeDelta(event.delta);
        if (!delta) break;

        yield send({ event_type: 'step.delta', index: stepIndex, delta });
        break;
      }

      case 'content.stop': {
        const stepIndex = steps.get(event.content_index);
        if (stepIndex === undefined) break;
        steps.delete(event.content_index);

        yield send({ event_type: 'step.stop', index: stepIndex });
        break;
      }

      case 'response.delta':
        // Recorded rather than emitted: the status belongs on
        // `interaction.completed`, and there is no separate frame for it.
        if (event.usage !== undefined) lastUsage = event.usage;
        break;

      case 'response.done': {
        const res = event.response;
        if (res.id !== '') id = res.id;
        if (res.model !== '') model = res.model;
        lastStatus = res.status;
        if (res.usage !== undefined) lastUsage = res.usage;

        const hasToolCall =
          sawToolCall ||
          res.output.some((item) =>
            item.content.some((p) => p.type === 'tool_call'),
          );

        yield send({
          event_type: 'interaction.completed',
          interaction: interaction(
            fromStatus(lastStatus, hasToolCall),
            lastUsage,
            encodeSteps(res),
          ),
        });
        return;
      }

      case 'error':
        // ⚠️ `code` is a **string** in this envelope (`"not_found"`), not the
        // integer the HTTP error body carries. Two different shapes for the same
        // API.
        yield send({
          event_type: 'error',
          error: {
            code: event.error.category,
            message: event.error.message,
          },
        });
        return;

      default:
        break;
    }
  }
}

/** The empty step a `step.start` announces, before any delta fills it. */
function stepShellFor(
  part: Extract<HelixEvent, { type: 'content.start' }>['part'],
): Record<string, unknown> {
  switch (part.type) {
    case 'tool_call':
      return {
        type: 'function_call',
        id: part.id,
        name: part.name,
        arguments: {},
      };
    case 'reasoning':
      return { type: 'thought' };
    default:
      return { type: 'model_output', content: [] };
  }
}

function encodeDelta(
  delta: Extract<HelixEvent, { type: 'content.delta' }>['delta'],
): Record<string, unknown> | null {
  switch (delta.type) {
    case 'text':
      return { type: 'text', text: delta.text };
    case 'reasoning':
      return {
        type: 'thought_summary',
        content: { type: 'text', text: delta.text },
      };
    case 'tool_arguments':
      // Straight through, no buffering — the whole difference from
      // `stream.encode.ts`.
      return { type: 'arguments_delta', arguments: delta.partial };
    default:
      return null;
  }
}

/**
 * The accumulated response as steps, for the terminal event.
 *
 * Deliberately not shared with `response.interactions.ts`: that one answers a
 * whole request and may emit a `thought` before the text it explains, while this
 * one only has to restate what already went out in order.
 */
function encodeSteps(
  res: Extract<HelixEvent, { type: 'response.done' }>['response'],
): unknown[] {
  const steps: unknown[] = [];

  for (const item of res.output) {
    const texts: Record<string, unknown>[] = [];

    const flush = (): void => {
      if (texts.length === 0) return;
      steps.push({ type: 'model_output', content: [...texts] });
      texts.length = 0;
    };

    for (const part of item.content) {
      if (part.type === 'output_text') {
        texts.push({ type: 'text', text: part.text });
        continue;
      }
      if (part.type === 'reasoning') {
        flush();
        steps.push({
          type: 'thought',
          ...(part.text !== undefined && {
            summary: [{ type: 'text', text: part.text }],
          }),
          ...(part.signature !== undefined && { signature: part.signature }),
        });
        continue;
      }
      if (part.type === 'tool_call') {
        flush();
        steps.push({
          type: 'function_call',
          id: part.id,
          name: part.name,
          arguments: part.arguments ?? {},
        });
      }
    }

    flush();
  }

  return steps;
}

function fromStatus(status: HelixResponseStatus, hasToolCall: boolean): string {
  if (hasToolCall) return 'requires_action';
  switch (status) {
    case 'in_progress':
      return 'in_progress';
    case 'incomplete':
      return 'incomplete';
    case 'failed':
      return 'failed';
    default:
      return 'completed';
  }
}

function encodeUsage(usage: HelixUsage): Record<string, unknown> {
  const out: Record<string, unknown> = {
    total_input_tokens: usage.input_tokens,
    total_output_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
  };
  if (usage.input_tokens_details?.cached_tokens !== undefined) {
    out.total_cached_tokens = usage.input_tokens_details.cached_tokens;
  }
  if (usage.input_tokens_details?.tool_use_tokens !== undefined) {
    out.total_tool_use_tokens = usage.input_tokens_details.tool_use_tokens;
  }
  if (usage.output_tokens_details?.reasoning_tokens !== undefined) {
    out.total_thought_tokens = usage.output_tokens_details.reasoning_tokens;
  }
  return out;
}
