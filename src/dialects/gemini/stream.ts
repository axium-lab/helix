/**
 * Gemini streaming → IR events.
 *
 * Simpler than OpenAI's, for a reason the mock-tier tests established against live
 * traffic: **each frame is a structurally complete `GenerateContentResponse` whose
 * text is a fragment**. Earlier notes claimed Gemini sent snapshots requiring a
 * diff; it does not. The fragments concatenate exactly like OpenAI's deltas.
 *
 * Two things do differ, and both shape this file:
 *
 * 1. **Tool arguments arrive whole.** `functionCall.args` is a complete object in
 *    one frame, never split. So a tool call is start + one delta + stop, emitted
 *    together — the reverse of OpenAI, where the fragments are the whole problem.
 * 2. **`parts` indices are not stable across frames.** Every frame carries a fresh
 *    one-element array, so `parts[0]` in frame 1 and `parts[0]` in frame 5 can be
 *    different kinds of content. Block indices are therefore assigned by this file
 *    in order of appearance, opening a new one whenever the kind changes.
 *
 * `finishReason` and `usageMetadata` appear only in the final frame.
 */

import { ResponseAccumulator } from '../../core/index.js';
import type {
  DecodedRequest,
  HelixEvent,
  HelixFinishReason,
  HelixUsage,
  OutputContentPart,
} from '../../core/index.js';
import { parseSse } from '../../transports/sse.js';
import { PROVIDER } from './shared.js';

type BlockKind = 'text' | 'reasoning' | 'tool_call';

interface OpenBlock {
  index: number;
  kind: BlockKind;
}

export async function* decodeGenerateStream(
  chunks: AsyncIterable<Uint8Array>,
  op: DecodedRequest,
): AsyncIterable<HelixEvent> {
  const requestedModel =
    op.operation === 'responses.create' ? op.request.model : '';
  const accumulator = new ResponseAccumulator(PROVIDER);

  let started = false;
  let nextIndex = 0;
  /** The currently open block per candidate, so `n > 1` does not interleave. */
  const open = new Map<number, OpenBlock>();

  const emit = function* (event: HelixEvent): Generator<HelixEvent> {
    accumulator.push(event);
    yield event;
  };

  const closeBlock = function* (outputIndex: number): Generator<HelixEvent> {
    const block = open.get(outputIndex);
    if (!block) return;
    open.delete(outputIndex);
    yield* emit({
      type: 'content.stop',
      output_index: outputIndex,
      content_index: block.index,
    });
  };

  /** Returns the index to write to, opening a new block when the kind changes. */
  const blockFor = function* (
    outputIndex: number,
    kind: BlockKind,
    part: OutputContentPart,
  ): Generator<HelixEvent, number> {
    const current = open.get(outputIndex);
    if (current?.kind === kind) return current.index;

    if (current) yield* closeBlock(outputIndex);

    const index = nextIndex;
    nextIndex += 1;
    open.set(outputIndex, { index, kind });

    yield* emit({
      type: 'content.start',
      output_index: outputIndex,
      content_index: index,
      part,
    });
    return index;
  };

  for await (const frame of parseSse(chunks)) {
    const body = safeParse(frame.data);
    if (!body) continue;

    if (!started) {
      started = true;
      yield* emit({
        type: 'response.start',
        id: str(body.responseId),
        model: str(body.modelVersion) || requestedModel,
        // Gemini sends no timestamp, in streaming or otherwise.
        created_at: null,
      });
    }

    const candidates = Array.isArray(body.candidates) ? body.candidates : [];

    for (const entry of candidates) {
      if (typeof entry !== 'object' || entry === null) continue;
      const candidate = entry as Record<string, unknown>;
      const outputIndex = num(candidate.index);

      const content = candidate.content as Record<string, unknown> | undefined;
      const parts = Array.isArray(content?.parts) ? content.parts : [];

      for (const rawPart of parts) {
        if (typeof rawPart !== 'object' || rawPart === null) continue;
        const part = rawPart as Record<string, unknown>;

        if (
          typeof part.functionCall === 'object' &&
          part.functionCall !== null
        ) {
          const call = part.functionCall as Record<string, unknown>;
          if (typeof call.name !== 'string') continue;

          // A synthesised id, deterministic from position — Gemini sends none, and
          // the request side does exactly the same.
          const id =
            typeof call.id === 'string' && call.id !== ''
              ? call.id
              : `call_gemini_${outputIndex}_${nextIndex}`;

          const index = yield* blockFor(outputIndex, 'tool_call', {
            type: 'tool_call',
            id,
            name: call.name,
            arguments: {},
            // Sibling of `functionCall`, as in the non-streaming body. It is
            // seeded here rather than added later because `ResponseAccumulator`
            // only overwrites `arguments` and `raw_arguments` when the block
            // closes, so anything else set on the opening part survives intact.
            ...(typeof part.thoughtSignature === 'string' && {
              signature: part.thoughtSignature,
            }),
          });

          // Whole, not fragmented. Serialised because `HelixDelta` carries argument
          // text — which is what OpenAI and Anthropic stream — and the accumulator
          // parses it back on close.
          yield* emit({
            type: 'content.delta',
            output_index: outputIndex,
            content_index: index,
            delta: {
              type: 'tool_arguments',
              partial: JSON.stringify(call.args ?? {}),
            },
          });
          // Nothing more will arrive for this call, so close it now.
          yield* closeBlock(outputIndex);
          continue;
        }

        if (typeof part.text !== 'string' || part.text === '') continue;

        // Reasoning is a flagged text part, not a distinct field.
        if (part.thought === true) {
          const index = yield* blockFor(outputIndex, 'reasoning', {
            type: 'reasoning',
            text: '',
          });
          yield* emit({
            type: 'content.delta',
            output_index: outputIndex,
            content_index: index,
            delta: { type: 'reasoning', text: part.text },
          });
          continue;
        }

        const index = yield* blockFor(outputIndex, 'text', {
          type: 'output_text',
          text: '',
        });
        yield* emit({
          type: 'content.delta',
          output_index: outputIndex,
          content_index: index,
          delta: { type: 'text', text: part.text },
        });
      }

      if (typeof candidate.finishReason === 'string') {
        // Close before reporting why it stopped, so buffered arguments are parsed.
        yield* closeBlock(outputIndex);

        const hasToolCall = accumulator
          .build()
          .output.some((item) =>
            item.content.some((p) => p.type === 'tool_call'),
          );

        yield* emit({
          type: 'response.delta',
          finish_reason: toFinishReason(candidate.finishReason, hasToolCall),
          ...(body.usageMetadata !== undefined && {
            usage: decodeUsage(body.usageMetadata),
          }),
        });
      }
    }

    // Usage can arrive in a frame with no finish reason on some models.
    if (
      body.usageMetadata !== undefined &&
      !candidates.some(
        (c) =>
          typeof c === 'object' &&
          c !== null &&
          typeof (c as Record<string, unknown>).finishReason === 'string',
      )
    ) {
      yield* emit({
        type: 'response.delta',
        usage: decodeUsage(body.usageMetadata),
      });
    }
  }

  // Anything still open when the stream ends — a dropped connection.
  for (const outputIndex of [...open.keys()]) {
    yield* closeBlock(outputIndex);
  }

  yield { type: 'response.done', response: accumulator.build() };
}

/**
 * The same rule as the non-streaming decoder: the parts win over the field,
 * because Gemini reports a tool call as `STOP`.
 */
function toFinishReason(
  reason: string,
  hasToolCall: boolean,
): HelixFinishReason {
  if (hasToolCall) return 'tool_use';
  switch (reason) {
    case 'MAX_TOKENS':
      return 'max_tokens';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'content_filter';
    case 'MALFORMED_FUNCTION_CALL':
      return 'error';
    default:
      return 'end_turn';
  }
}

function decodeUsage(usage: unknown): HelixUsage {
  const u = (usage ?? {}) as Record<string, unknown>;
  const out: HelixUsage = {
    input_tokens: num(u.promptTokenCount),
    output_tokens: num(u.candidatesTokenCount),
    total_tokens: num(u.totalTokenCount),
  };
  if (typeof u.cachedContentTokenCount === 'number') {
    out.input_tokens_details = { cached_tokens: u.cachedContentTokenCount };
  }
  if (typeof u.thoughtsTokenCount === 'number') {
    out.output_tokens_details = { reasoning_tokens: u.thoughtsTokenCount };
  }
  return out;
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

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}
