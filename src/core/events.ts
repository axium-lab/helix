/**
 * The streaming IR.
 *
 * Designed now, implemented later — deliberately. Bolting streaming on afterwards
 * forces a rewrite of the output shapes, because a stream has to describe
 * *partial* versions of everything in `response.ts`. v0.1 hardcoded
 * `stream: false` and never faced this.
 *
 * The model is **blocks with start / delta / stop**, which is Anthropic's shape,
 * because it is the most expressive of the three and the other two collapse into
 * it:
 *
 * - **Anthropic** already sends `content_block_start` / `_delta` / `_stop`.
 * - **OpenAI chat** sends flat `choices[].delta` chunks: the dialect synthesises
 *   block boundaries by watching when the delta changes kind.
 * - **Gemini** sends a text *fragment* inside a structurally complete
 *   `GenerateContentResponse` envelope, with `finishReason` and `usageMetadata`
 *   only in the final frame.
 *
 * An earlier version of this comment claimed Gemini sent whole snapshots that a
 * dialect would have to **diff**. That was wrong, and the mock-tier tests in
 * `tests/mock/streaming.test.ts` disprove it against live traffic: the fragments
 * concatenate exactly like OpenAI's deltas, and only the wrapper differs. Which
 * makes all three dialects the same job — accumulate text, then emit terminal
 * metadata — rather than one of them needing a diffing algorithm.
 *
 * The reverse direction — going from these events to a provider's chunk format —
 * is `encodeStream`, and it is why the events carry indices: without them,
 * interleaved parts cannot be reassembled.
 */

import type { HelixResponse, HelixUsage, OutputContentPart } from './response.js';
import type { HelixFinishReason } from './response.js';
import type { HelixError } from './errors.js';

/**
 * An incremental piece of content.
 *
 * The streaming asymmetry that matters: **tool arguments arrive fragmented on
 * OpenAI and Anthropic but whole on Gemini.** OpenAI streams
 * `delta.tool_calls[].function.arguments` as pieces of an incomplete JSON string,
 * Anthropic streams `input_json_delta.partial_json`, while Gemini sends the
 * complete `functionCall.args` object in one chunk.
 *
 * So `tool_arguments` carries a raw string fragment that is **not valid JSON on
 * its own**. A consumer must concatenate before parsing; a dialect encoding to
 * Gemini must buffer until the block closes.
 */
export type HelixDelta =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_arguments'; partial: string };

/**
 * Where an event applies.
 *
 * Two indices because both dimensions exist: `output_index` selects the message
 * (only ever `0` unless `n` / `candidateCount` > 1, which OpenAI exposes as
 * `choices[i]`), and `content_index` selects the part within it.
 */
interface EventPosition {
  output_index: number;
  content_index: number;
}

/** The response is starting. Metadata only — no content yet. */
export interface ResponseStartEvent {
  type: 'response.start';
  id: string;
  model: string;
  created_at: number | null;
}

/**
 * A content part is opening.
 *
 * `part` is the part in its initial state, with empty or absent content — a
 * `tool_call` block opens with its `id` and `name` known but `arguments` still
 * unstreamed, which is what lets a consumer route the deltas that follow.
 */
export interface ContentStartEvent extends EventPosition {
  type: 'content.start';
  part: OutputContentPart;
}

export interface ContentDeltaEvent extends EventPosition {
  type: 'content.delta';
  delta: HelixDelta;
}

export interface ContentStopEvent extends EventPosition {
  type: 'content.stop';
}

/**
 * Terminal metadata, before the response closes.
 *
 * Separate from `response.done` because providers send it separately: Anthropic's
 * `message_delta` carries `stop_reason` and final usage while blocks are already
 * closed.
 */
export interface ResponseDeltaEvent {
  type: 'response.delta';
  finish_reason?: HelixFinishReason;
  usage?: HelixUsage;
}

/**
 * The stream is complete, with the fully accumulated response.
 *
 * Carrying the assembled `HelixResponse` here is a convenience with a purpose:
 * the dialect has to accumulate anyway to know when blocks close, so handing the
 * result over costs nothing and spares every consumer from reimplementing
 * accumulation. It also means `responses.create` can be implemented as
 * `responses.stream` drained to its last event.
 */
export interface ResponseDoneEvent {
  type: 'response.done';
  response: HelixResponse;
}

/**
 * The stream failed partway through.
 *
 * An event rather than a thrown exception, because by the time it happens the
 * consumer is already inside a `for await` and may have rendered half an answer.
 * Throwing would discard the context of how far it got; an event lets the
 * consumer decide.
 *
 * Terminal: no further events follow, and `response.done` will not arrive.
 */
export interface ErrorEvent {
  type: 'error';
  error: HelixError;
}

export type HelixEvent =
  | ResponseStartEvent
  | ContentStartEvent
  | ContentDeltaEvent
  | ContentStopEvent
  | ResponseDeltaEvent
  | ResponseDoneEvent
  | ErrorEvent;

/** The event kinds, for exhaustiveness checks and logging. */
export type HelixEventType = HelixEvent['type'];
