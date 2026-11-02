/**
 * IR events → Gemini streaming bytes.
 *
 * The mirror of the decoder's problem. Decoding, Gemini's whole-argument objects
 * were the easy case; **encoding, they are the hard one**: the IR streams argument
 * text in fragments, and Gemini needs a complete `args` object in a single frame.
 * So tool calls are buffered until their block closes, and only then emitted.
 *
 * Text needs no buffering — each fragment goes out as its own frame, wrapped in the
 * complete response envelope Gemini uses.
 */

import type { HelixEvent, HelixFinishReason } from '../../core/index.js';
import { formatSse } from '../../transports/sse.js';

interface PendingCall {
  name: string;
  buffer: string;
  /** Held with the call so it can go out on the frame that closes the block. */
  signature?: string;
}

export async function* encodeGenerateStream(
  events: AsyncIterable<HelixEvent>,
): AsyncIterable<Uint8Array> {
  let responseId = '';
  let modelVersion = '';

  /** Tool calls awaiting their closing event, keyed by content index. */
  const pending = new Map<number, PendingCall>();

  /**
   * Every frame repeats the full envelope — that is the shape Gemini streams, and
   * the reason its frames can be read by the non-streaming decoder.
   */
  const frame = (
    candidate: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): Uint8Array =>
    formatSse({
      data: JSON.stringify({
        candidates: [candidate],
        ...extra,
        ...(modelVersion !== '' && { modelVersion }),
        ...(responseId !== '' && { responseId }),
      }),
    });

  const textFrame = (outputIndex: number, text: string): Uint8Array =>
    frame({
      content: { parts: [{ text }], role: 'model' },
      index: outputIndex,
    });

  for await (const event of events) {
    switch (event.type) {
      case 'response.start':
        responseId = event.id;
        modelVersion = event.model;
        // No frame of its own: Gemini has no "stream started" event, so the first
        // content frame is the first thing on the wire.
        break;

      case 'content.start':
        if (event.part.type === 'tool_call') {
          pending.set(event.content_index, {
            name: event.part.name,
            buffer: '',
            ...(event.part.signature !== undefined && {
              signature: event.part.signature,
            }),
          });
        }
        break;

      case 'content.delta':
        switch (event.delta.type) {
          case 'text':
            yield textFrame(event.output_index, event.delta.text);
            break;

          case 'reasoning':
            // A flagged text part, not a separate field.
            yield frame({
              content: {
                parts: [{ text: event.delta.text, thought: true }],
                role: 'model',
              },
              index: event.output_index,
            });
            break;

          case 'tool_arguments': {
            // Held back: emitting a fragment would produce invalid `args`.
            const call = pending.get(event.content_index);
            if (call) call.buffer += event.delta.partial;
            break;
          }
        }
        break;

      case 'content.stop': {
        const call = pending.get(event.content_index);
        if (!call) break;
        pending.delete(event.content_index);

        yield frame({
          content: {
            parts: [
              {
                // No `id`, matching the non-streaming encoder: Gemini ignores it
                // and correlates by name (**asymmetry 1**).
                functionCall: { name: call.name, args: parseArgs(call.buffer) },
                // Sibling of `functionCall`, so a client reading this stream can
                // replay the call without a 400 — same requirement as the
                // non-streaming body.
                ...(call.signature !== undefined && {
                  thoughtSignature: call.signature,
                }),
              },
            ],
            role: 'model',
          },
          index: event.output_index,
        });
        break;
      }

      case 'response.delta':
        if (event.finish_reason !== undefined) {
          // Gemini puts the finish reason and usage in a final frame whose parts
          // are empty.
          yield frame(
            {
              content: { parts: [], role: 'model' },
              finishReason: fromFinishReason(event.finish_reason),
              index: 0,
            },
            event.usage !== undefined
              ? {
                  usageMetadata: {
                    promptTokenCount: event.usage.input_tokens,
                    candidatesTokenCount: event.usage.output_tokens,
                    totalTokenCount: event.usage.total_tokens,
                  },
                }
              : {},
          );
        }
        break;

      case 'error':
        // Gemini has no in-band error frame, so its standard error envelope goes
        // out as a frame of its own. Headers left with a 200, so this is the only
        // channel left.
        yield formatSse({
          data: JSON.stringify({
            error: {
              code: event.error.httpStatus,
              message: event.error.message,
              status: 'INTERNAL',
            },
          }),
        });
        return;

      case 'response.done':
        // Everything was already sent; Gemini has no terminator, not even a
        // sentinel like OpenAI's `[DONE]`.
        return;

      default:
        break;
    }
  }
}

/** The buffer is complete by the time a block closes; `{}` if it never arrived. */
function parseArgs(buffer: string): unknown {
  if (buffer === '') return {};
  try {
    return JSON.parse(buffer);
  } catch {
    return {};
  }
}

function fromFinishReason(reason: HelixFinishReason): string {
  switch (reason) {
    case 'max_tokens':
    case 'context_window_exceeded':
      return 'MAX_TOKENS';
    case 'content_filter':
      return 'SAFETY';
    case 'error':
      return 'MALFORMED_FUNCTION_CALL';
    // Gemini reports a tool call as STOP — the asymmetry, running outward.
    default:
      return 'STOP';
  }
}
