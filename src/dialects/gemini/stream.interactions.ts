/**
 * Interactions streaming → IR events.
 *
 * The closest fit to the IR's event model of any surface in this project, because
 * both were designed around the same idea: named lifecycle events wrapping
 * indexed content blocks.
 *
 * ```
 *  interaction.created   →  response.start
 *  step.start            →  content.start
 *  step.delta            →  content.delta
 *  step.stop             →  content.stop
 *  interaction.completed →  response.delta (finish reason + usage) + response.done
 *  error                 →  error
 * ```
 *
 * Two things this surface fixes, both of which `stream.ts` had to work around:
 *
 * 1. **Block indices are stable.** Every event carries an `index` assigned by the
 *    server, so nothing has to be tracked by order of appearance. `stream.ts`
 *    assigns its own because `parts[0]` means something different in every frame.
 * 2. **`step.start` announces the kind up front**, so a block never has to be
 *    closed and reopened because the content changed type mid-stream.
 *
 * And one thing it reverses. **Tool arguments arrive fragmented here** — as
 * `arguments_delta` string pieces, exactly like OpenAI and Anthropic — where
 * `generateContent` sends `functionCall.args` whole in one frame. So this file
 * behaves like the OpenAI decoder and unlike its own sibling: a tool call is
 * start, many deltas, then stop.
 */

import { HelixError, ResponseAccumulator } from '../../core/index.js';
import type {
  DecodedRequest,
  HelixDelta,
  HelixErrorCategory,
  HelixEvent,
  HelixFinishReason,
  HelixUsage,
  OutputContentPart,
} from '../../core/index.js';
import { parseSse } from '../../transports/sse.js';
import { PROVIDER } from './shared.js';

/** Only one output item on this surface: there is no `candidateCount`. */
const OUTPUT_INDEX = 0;

export async function* decodeInteractionsStream(
  chunks: AsyncIterable<Uint8Array>,
  op: DecodedRequest,
): AsyncIterable<HelixEvent> {
  const requestedModel =
    op.operation === 'responses.create' ? op.request.model : '';
  const accumulator = new ResponseAccumulator(PROVIDER);

  let started = false;
  /**
   * Server index → the IR content index we opened for it.
   *
   * A translation table rather than a passthrough: the server numbers *steps*,
   * including ones the IR has no block for (a `function_result` step is not
   * output), so the two sequences drift apart and cannot be assumed equal.
   */
  const blocks = new Map<number, number>();
  let nextIndex = 0;
  let lastStatus = '';
  let lastUsage: HelixUsage | undefined;

  const emit = function* (event: HelixEvent): Generator<HelixEvent> {
    accumulator.push(event);
    yield event;
  };

  const closeBlock = function* (serverIndex: number): Generator<HelixEvent> {
    const contentIndex = blocks.get(serverIndex);
    if (contentIndex === undefined) return;
    blocks.delete(serverIndex);
    yield* emit({
      type: 'content.stop',
      output_index: OUTPUT_INDEX,
      content_index: contentIndex,
    });
  };

  for await (const frame of parseSse(chunks)) {
    const event = safeParse(frame.data);
    if (!event) continue;

    const eventType = str(event.event_type);

    // Usage rides along as metadata on any event, so it is harvested from every
    // one rather than only from the terminal frame.
    const metaUsage = usageFrom(event.metadata);
    if (metaUsage) lastUsage = metaUsage;

    if (eventType === 'interaction.created') {
      const interaction = record(event.interaction);
      if (!started) {
        started = true;
        yield* emit({
          type: 'response.start',
          id: str(interaction?.id),
          model: str(interaction?.model) || requestedModel,
          created_at: toEpochSeconds(interaction?.created),
        });
      }
      continue;
    }

    if (eventType === 'interaction.status_update') {
      // Carries no content — only worth recording, so a stream that ends without
      // `interaction.completed` still knows how it went.
      lastStatus = str(event.status);
      continue;
    }

    if (eventType === 'step.start') {
      const step = record(event.step);
      const part = partForStep(step);
      // A step with no IR block — `function_result`, a native tool call — is
      // skipped rather than assigned an index it would never use.
      if (!part) continue;

      const contentIndex = nextIndex;
      nextIndex += 1;
      blocks.set(num(event.index), contentIndex);

      yield* emit({
        type: 'content.start',
        output_index: OUTPUT_INDEX,
        content_index: contentIndex,
        part,
      });
      continue;
    }

    if (eventType === 'step.delta') {
      const contentIndex = blocks.get(num(event.index));
      if (contentIndex === undefined) continue;

      const delta = deltaFor(record(event.delta));
      if (!delta) continue;

      yield* emit({
        type: 'content.delta',
        output_index: OUTPUT_INDEX,
        content_index: contentIndex,
        delta,
      });
      continue;
    }

    if (eventType === 'step.stop') {
      // `step_usage` is this step's share; `usage` is the running total. Only the
      // total maps to the IR, which has no per-block accounting.
      const stepTotal = usageFrom({ total_usage: event.usage });
      if (stepTotal) lastUsage = stepTotal;
      yield* closeBlock(num(event.index));
      continue;
    }

    if (eventType === 'interaction.completed') {
      const interaction = record(event.interaction);
      lastStatus = str(interaction?.status) || lastStatus;

      const bodyUsage = decodeUsage(interaction?.usage);
      if (bodyUsage) lastUsage = bodyUsage;

      // Close anything still open before reporting why it stopped, so buffered
      // tool arguments are parsed into the accumulated response.
      for (const serverIndex of [...blocks.keys()]) {
        yield* closeBlock(serverIndex);
      }

      const hasToolCall = accumulator
        .build()
        .output.some((item) => item.content.some((p) => p.type === 'tool_call'));

      yield* emit({
        type: 'response.delta',
        finish_reason: toFinishReason(lastStatus, hasToolCall),
        ...(lastUsage !== undefined && { usage: lastUsage }),
      });
      continue;
    }

    if (eventType === 'error') {
      // ⚠️ A different envelope from the HTTP one: `code` is a string here
      // (`"not_found"`), not the integer Google's REST errors carry.
      const error = record(event.error);
      yield* emit({
        type: 'error',
        error: new HelixError({
          category: categoryFor(str(error?.code)),
          message: str(error?.message) || 'The interaction stream failed.',
          provider: PROVIDER,
          ...(error?.code !== undefined && { meta: { code: error.code } }),
        }),
      });
    }
  }

  // A dropped connection: whatever is open still has to be closed, and the
  // finish reason never arrived.
  for (const serverIndex of [...blocks.keys()]) {
    yield* closeBlock(serverIndex);
  }

  yield { type: 'response.done', response: accumulator.build() };
}

/**
 * The block a step opens, or `null` when the IR has no output arm for it.
 *
 * `step.start` states the kind up front — the reason this surface never has to
 * close and reopen a block the way `stream.ts` does.
 */
function partForStep(
  step: Record<string, unknown> | null,
): OutputContentPart | null {
  switch (str(step?.type)) {
    case 'model_output':
      return { type: 'output_text', text: '' };
    case 'thought':
      return { type: 'reasoning' };
    case 'function_call':
      return {
        type: 'tool_call',
        // Present from the start here, unlike `generateContent` where it has to
        // be synthesised from position.
        id: str(step?.id),
        name: str(step?.name),
        arguments: {},
      };
    default:
      return null;
  }
}

function deltaFor(delta: Record<string, unknown> | null): HelixDelta | null {
  switch (str(delta?.type)) {
    case 'text':
      return { type: 'text', text: str(delta?.text) };

    case 'thought_summary': {
      // The text sits one level down, inside a `Content`.
      const content = record(delta?.content);
      return { type: 'reasoning', text: str(content?.text) };
    }

    case 'arguments_delta':
      // **A string fragment, not valid JSON on its own** — the accumulator
      // concatenates before parsing. The opposite of `generateContent`, which
      // sends arguments whole.
      return { type: 'tool_arguments', partial: str(delta?.arguments) };

    // `thought_signature` has no delta arm in the IR: a signature is not text and
    // appending it to the reasoning block would corrupt it. It survives on the
    // non-streaming path, where it is a field of the thought step.
    default:
      return null;
  }
}

/**
 * Status → finish reason.
 *
 * As everywhere else in this dialect, a pending tool call wins over the reported
 * status: the IR's contract is that no provider field is authoritative for
 * `tool_use`.
 */
function toFinishReason(
  status: string,
  hasToolCall: boolean,
): HelixFinishReason {
  if (hasToolCall) return 'tool_use';
  switch (status) {
    case 'incomplete':
      return 'max_tokens';
    case 'failed':
    case 'cancelled':
      return 'error';
    default:
      return 'end_turn';
  }
}

/**
 * The in-stream error `code` is a lowercase slug (`"not_found"`), where the HTTP
 * error body carries an integer and an `UPPER_SNAKE` status. Only the slugs the
 * API documents are mapped; anything else stays `unknown` rather than being
 * guessed into a category a caller might branch on.
 */
function categoryFor(code: string): HelixErrorCategory {
  switch (code) {
    case 'not_found':
      return 'not_found';
    case 'invalid_argument':
    case 'failed_precondition':
      return 'invalid_request';
    case 'permission_denied':
      return 'permission_denied';
    case 'unauthenticated':
      return 'auth_error';
    case 'resource_exhausted':
      return 'rate_limit';
    case 'deadline_exceeded':
      return 'timeout';
    case 'internal':
    case 'unavailable':
      return 'server_error';
    default:
      return 'unknown';
  }
}

function usageFrom(metadata: unknown): HelixUsage | undefined {
  const meta = record(metadata);
  return meta ? decodeUsage(meta.total_usage) : undefined;
}

function decodeUsage(usage: unknown): HelixUsage | undefined {
  const u = record(usage);
  if (!u) return undefined;

  const out: HelixUsage = {
    input_tokens: num(u.total_input_tokens),
    output_tokens: num(u.total_output_tokens),
    total_tokens: num(u.total_tokens),
  };
  if (typeof u.total_cached_tokens === 'number') {
    out.input_tokens_details = { cached_tokens: u.total_cached_tokens };
  }
  if (typeof u.total_thought_tokens === 'number') {
    out.output_tokens_details = { reasoning_tokens: u.total_thought_tokens };
  }
  return out;
}

function toEpochSeconds(value: unknown): number | null {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

function safeParse(data: string): Record<string, unknown> | null {
  if (data === '') return null;
  try {
    return record(JSON.parse(data));
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}
