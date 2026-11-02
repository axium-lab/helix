/**
 * `HelixEvent` stream → `HelixResponse`.
 *
 * Every dialect needs this: `response.done` carries the fully assembled
 * `HelixResponse`, and a dialect has to accumulate anyway to know when content
 * blocks close. Writing it once here is what stops three subtly different
 * accumulators from existing — and it is exported, because a consumer holding
 * events wants the same thing.
 *
 * The design is driven by what the mock-tier tests observed on live traffic
 * (`tests/mock/streaming.test.ts`): **all three providers concatenate**. None of
 * them sends snapshots that need diffing, so this only ever appends.
 */

import { HelixObject } from './object.js';
import { emptyUsage } from './usage.js';
import type {
  HelixEvent,
  HelixDelta,
} from './events.js';
import type {
  HelixFinishReason,
  HelixResponse,
  HelixResponseStatus,
  HelixUsage,
  OutputContentPart,
  OutputItem,
} from './response.js';

interface PartState {
  part: OutputContentPart;
  /**
   * Tool arguments arrive as fragments of an incomplete JSON string, so they are
   * buffered as text and parsed only when the block closes. Parsing early would
   * fail on every fragment but the last.
   */
  argumentsBuffer: string;
  closed: boolean;
}

interface MessageState {
  id: string;
  parts: Map<number, PartState>;
}

export class ResponseAccumulator {
  private id = '';
  private model = '';
  private createdAt: number | null = null;
  private finishReason: HelixFinishReason | null = null;
  private usage: HelixUsage = emptyUsage();
  private error: unknown = null;
  private failed = false;
  private finished = false;

  private readonly messages = new Map<number, MessageState>();

  constructor(
    private readonly provider: string,
    /** Kept for `metadata.raw`; a stream has no single payload to point at. */
    private raw: unknown = null,
  ) {}

  /** Whether a terminal event has been seen. */
  get done(): boolean {
    return this.finished;
  }

  push(event: HelixEvent): void {
    switch (event.type) {
      case 'response.start':
        this.id = event.id;
        this.model = event.model;
        this.createdAt = event.created_at;
        break;

      case 'content.start':
        this.messageAt(event.output_index).parts.set(event.content_index, {
          part: structuredClone(event.part),
          argumentsBuffer: '',
          closed: false,
        });
        break;

      case 'content.delta':
        this.applyDelta(event.output_index, event.content_index, event.delta);
        break;

      case 'content.stop': {
        const state = this.messageAt(event.output_index).parts.get(
          event.content_index,
        );
        if (state) {
          this.finalisePart(state);
          state.closed = true;
        }
        break;
      }

      case 'response.delta':
        if (event.finish_reason !== undefined) {
          this.finishReason = event.finish_reason;
        }
        if (event.usage !== undefined) this.usage = event.usage;
        break;

      case 'response.done':
        this.finished = true;
        break;

      case 'error':
        this.error = event.error;
        this.failed = true;
        this.finished = true;
        break;
    }
  }

  /** Attaches the raw provider payload, when a dialect has one worth keeping. */
  setRaw(raw: unknown): void {
    this.raw = raw;
  }

  /**
   * The response as it stands.
   *
   * Callable mid-stream, not only at the end: a consumer rendering progressively
   * can ask for a snapshot after any event.
   */
  build(): HelixResponse {
    const output = this.buildOutput();

    return {
      id: this.id,
      object: HelixObject.Response,
      created_at: this.createdAt,
      completed_at: null,
      status: this.buildStatus(),
      finish_reason: this.finishReason,
      error: this.error,
      model: this.model,
      output,
      output_text: output
        .flatMap((item) => item.content)
        .filter(
          (p): p is Extract<OutputContentPart, { type: 'output_text' }> =>
            p.type === 'output_text',
        )
        .map((p) => p.text)
        .join(''),
      usage: this.usage,
      metadata: { provider: this.provider, raw: this.raw },
    };
  }

  /**
   * Derived from the data, not from having seen a terminal event.
   *
   * Knowing *why* generation stopped is what makes a response finished — and it is
   * the only workable rule, because a dialect builds the response it puts inside
   * `response.done`, so at that moment no terminal event has been pushed yet.
   * Keying off `finished` would make every streamed response report
   * `in_progress` forever.
   */
  private buildStatus(): HelixResponseStatus {
    if (this.failed) return 'failed';
    if (this.finishReason === null) return 'in_progress';
    // Same rule as the non-streaming decoders: stopped early is `incomplete`.
    if (
      this.finishReason === 'max_tokens' ||
      this.finishReason === 'content_filter' ||
      this.finishReason === 'context_window_exceeded'
    ) {
      return 'incomplete';
    }
    return 'completed';
  }

  private buildOutput(): OutputItem[] {
    const items: OutputItem[] = [];

    // Numeric order, because a Map preserves insertion order and events can
    // legitimately arrive interleaved across indices when n > 1.
    for (const index of [...this.messages.keys()].sort((a, b) => a - b)) {
      const message = this.messages.get(index);
      if (!message) continue;

      const parts: OutputContentPart[] = [];
      for (const partIndex of [...message.parts.keys()].sort((a, b) => a - b)) {
        const state = message.parts.get(partIndex);
        if (!state) continue;
        // Snapshot mid-stream: parse what has arrived so far without mutating,
        // so a later delta still appends to the buffer.
        parts.push(state.closed ? state.part : previewOf(state));
      }

      if (parts.length > 0) {
        items.push({
          type: 'message',
          id: message.id,
          role: 'assistant',
          content: parts,
          // Same signal as the response status: a finish reason means done.
          status: this.finishReason === null ? 'in_progress' : 'completed',
        });
      }
    }

    return items;
  }

  private messageAt(index: number): MessageState {
    let message = this.messages.get(index);
    if (!message) {
      // Derived from the response id so it is stable and dialect-independent.
      message = { id: `${this.id}-${index}`, parts: new Map() };
      this.messages.set(index, message);
    }
    return message;
  }

  private applyDelta(
    outputIndex: number,
    contentIndex: number,
    delta: HelixDelta,
  ): void {
    const message = this.messageAt(outputIndex);
    let state = message.parts.get(contentIndex);

    if (!state) {
      // A delta with no preceding `content.start`. Tolerated rather than dropped:
      // OpenAI's chat stream has no block-start concept, so a dialect synthesising
      // boundaries can legitimately produce this ordering.
      state = {
        part: seedPartFor(delta),
        argumentsBuffer: '',
        closed: false,
      };
      message.parts.set(contentIndex, state);
    }

    switch (delta.type) {
      case 'text':
        if (state.part.type === 'output_text') state.part.text += delta.text;
        break;
      case 'reasoning':
        if (state.part.type === 'reasoning') {
          state.part.text = (state.part.text ?? '') + delta.text;
        }
        break;
      case 'tool_arguments':
        state.argumentsBuffer += delta.partial;
        break;
    }
  }

  /** Parses the buffered argument fragments now that the block is complete. */
  private finalisePart(state: PartState): void {
    if (state.part.type !== 'tool_call') return;

    state.part.raw_arguments = state.argumentsBuffer;
    state.part.arguments = parseArguments(state.argumentsBuffer);
  }
}

function seedPartFor(delta: HelixDelta): OutputContentPart {
  switch (delta.type) {
    case 'text':
      return { type: 'output_text', text: '' };
    case 'reasoning':
      return { type: 'reasoning', text: '' };
    case 'tool_arguments':
      return { type: 'tool_call', id: '', name: '', arguments: {} };
  }
}

/** A non-mutating view of an open part, for mid-stream snapshots. */
function previewOf(state: PartState): OutputContentPart {
  if (state.part.type !== 'tool_call') return state.part;
  return {
    ...state.part,
    raw_arguments: state.argumentsBuffer,
    arguments: parseArguments(state.argumentsBuffer),
  };
}

/**
 * Fragments concatenate into JSON, but only once complete. Mid-stream the buffer
 * is a truncated object, so a failed parse is expected rather than exceptional and
 * yields `{}` instead of throwing.
 */
function parseArguments(buffer: string): unknown {
  if (buffer === '') return {};
  try {
    return JSON.parse(buffer);
  } catch {
    return {};
  }
}

/**
 * Drains a stream into a single response.
 *
 * The shortcut that lets `responses.create` be expressed as `responses.stream`
 * drained to its end, and the obvious thing a consumer wants when it decides
 * mid-flight that it does not need the increments after all.
 *
 * Named for both ends of the transformation rather than for the verb: `accumulate`
 * alone would not say *what* is being accumulated, in a package that also deals in
 * files, models and message histories.
 */
export async function eventsToResponse(
  events: AsyncIterable<HelixEvent>,
  provider: string,
): Promise<HelixResponse> {
  const accumulator = new ResponseAccumulator(provider);

  for await (const event of events) {
    // `response.done` already carries the assembled response; prefer it, since the
    // dialect may know things the events did not carry.
    if (event.type === 'response.done') return event.response;
    accumulator.push(event);
  }

  return accumulator.build();
}
