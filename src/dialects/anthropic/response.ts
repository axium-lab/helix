/**
 * `Message` ⇄ IR, both directions.
 *
 * The asymmetries resolved on the way back:
 *
 * - **3** — `stop_reason: "tool_use"` is reported truthfully here, but the IR
 *   still derives the reason from the parts, so that a tool call produces
 *   `tool_use` on every dialect alike.
 * - **4** — a refusal is a `stop_reason` plus structured `stop_details`, with
 *   no refusal text in `content`. When `stop_details.explanation` is present it
 *   becomes an `OutputRefusal` part, so a client that reads refusals as text
 *   (OpenAI's shape) still gets one.
 * - **8** — `input_tokens` counts only uncached tokens; see `usage.ts`.
 *
 * Two stop reasons have no exact IR counterpart. `model_context_window_exceeded`
 * has its own arm now. `pause_turn` — "send this back to continue" — does not:
 * it decodes as `end_turn` with `status: "incomplete"`, and the exact value
 * survives in `metadata.raw`. See known gap 3 in `index.ts`.
 */

import { HelixObject, emptyUsage } from '../../core/index.js';
import type {
  HelixFinishReason,
  HelixResponse,
  HelixResponseStatus,
  OutputContentPart,
  OutputItem,
  OutputReasoning,
  OutputToolCall,
  WireResponse,
} from '../../core/index.js';
import { PROVIDER, record, str } from './shared.js';
import { decodeMessagesUsage, encodeMessagesUsage } from './usage.js';

/* ────────────────────────────── decode ────────────────────────────── */

export function decodeMessagesResponse(
  res: WireResponse,
  requestedModel: string,
): HelixResponse {
  const body = (res.body ?? {}) as Record<string, unknown>;
  const id = str(body.id);
  const stopReason = typeof body.stop_reason === 'string' ? body.stop_reason : undefined;

  const content = decodeContentBlocks(body.content);

  // A refusal with words, when Anthropic offers them.
  const explanation = record(body.stop_details)?.explanation;
  if (stopReason === 'refusal' && typeof explanation === 'string' && explanation !== '') {
    content.push({ type: 'refusal', refusal: explanation });
  }

  const hasToolCall = content.some((p) => p.type === 'tool_call');
  const finishReason = toFinishReason(stopReason, hasToolCall);

  const output: OutputItem[] = [
    {
      type: 'message',
      // Derived from the response id, as the accumulator does, so the streaming
      // and non-streaming paths agree.
      id: `${id}-0`,
      role: 'assistant',
      content,
      status: toStatus(stopReason) === 'completed' ? 'completed' : 'incomplete',
    },
  ];

  return {
    id,
    object: HelixObject.Response,
    // Anthropic sends no timestamp at all, like Gemini.
    created_at: null,
    completed_at: null,
    status: toStatus(stopReason),
    finish_reason: finishReason,
    error: null,
    model: str(body.model) || requestedModel,
    output,
    output_text: flattenOutputText(output),
    usage: decodeMessagesUsage(body.usage) ?? emptyUsage(),
    metadata: { provider: PROVIDER, raw: res.body },
  };
}

export function decodeContentBlocks(blocks: unknown): OutputContentPart[] {
  if (!Array.isArray(blocks)) return [];

  const parts: OutputContentPart[] = [];
  for (const entry of blocks) {
    const part = decodeContentBlock(entry);
    if (part) parts.push(part);
  }
  return parts;
}

/**
 * One block → one part, or `null` for the server-tool blocks the IR cannot
 * carry (`server_tool_use`, `web_search_tool_result`, …), which survive only in
 * `metadata.raw`.
 */
export function decodeContentBlock(entry: unknown): OutputContentPart | null {
  const block = record(entry);
  if (!block) return null;

  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? { type: 'output_text', text: block.text } : null;

    case 'tool_use': {
      if (typeof block.id !== 'string' || typeof block.name !== 'string') return null;
      const call: OutputToolCall = {
        type: 'tool_call',
        id: block.id,
        name: block.name,
        arguments: block.input ?? {},
      };
      return call;
    }

    case 'thinking': {
      const reasoning: OutputReasoning = { type: 'reasoning', text: str(block.thinking) };
      if (typeof block.signature === 'string') reasoning.signature = block.signature;
      return reasoning;
    }

    case 'redacted_thinking': {
      const reasoning: OutputReasoning = { type: 'reasoning' };
      if (typeof block.data === 'string') reasoning.signature = block.data;
      return reasoning;
    }

    default:
      return null;
  }
}

export function toStatus(stopReason: string | undefined): HelixResponseStatus {
  switch (stopReason) {
    case undefined:
    case null:
      return 'in_progress';
    case 'end_turn':
    case 'stop_sequence':
    case 'tool_use':
    case 'refusal':
      return 'completed';
    // Cut off, or waiting to be resumed: either way not the whole answer.
    case 'max_tokens':
    case 'model_context_window_exceeded':
    case 'pause_turn':
      return 'incomplete';
    default:
      return 'completed';
  }
}

/** **Asymmetry 3**: `hasToolCall` wins over whatever the provider said. */
export function toFinishReason(
  stopReason: string | undefined,
  hasToolCall: boolean,
): HelixFinishReason | null {
  if (hasToolCall) return 'tool_use';

  switch (stopReason) {
    case 'end_turn':
      return 'end_turn';
    case 'max_tokens':
      return 'max_tokens';
    case 'stop_sequence':
      return 'stop_sequence';
    case 'tool_use':
      return 'tool_use';
    case 'refusal':
      return 'refusal';
    case 'model_context_window_exceeded':
      return 'context_window_exceeded';
    case 'pause_turn':
      return 'end_turn';
    case undefined:
      return null;
    default:
      return 'end_turn';
  }
}

function flattenOutputText(output: OutputItem[]): string {
  return output
    .flatMap((item) => item.content)
    .filter((p): p is Extract<OutputContentPart, { type: 'output_text' }> =>
      p.type === 'output_text',
    )
    .map((p) => p.text)
    .join('');
}

/* ────────────────────────────── encode ────────────────────────────── */

export function encodeMessagesResponse(res: HelixResponse): WireResponse {
  // One message per response on this wire; with `n > 1` only the first survives.
  const item = res.output[0];
  const parts = item?.content ?? [];

  const content = parts
    .map((part) => encodeContentBlock(part))
    .filter((block): block is Record<string, unknown> => block !== null);
  const refusal = parts.find(
    (p): p is Extract<OutputContentPart, { type: 'refusal' }> => p.type === 'refusal',
  );

  const stopReason = fromFinishReason(res.finish_reason, parts.some((p) => p.type === 'tool_call'));

  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: {
      id: res.id,
      type: 'message',
      role: 'assistant',
      model: res.model,
      content,
      stop_reason: stopReason,
      // The IR records that a stop sequence fired, not which one.
      stop_sequence: null,
      stop_details:
        stopReason === 'refusal'
          ? { type: 'refusal', category: null, explanation: refusal?.refusal ?? null }
          : null,
      usage: encodeMessagesUsage(res.usage),
    },
  };
}

/**
 * One part → one block, or `null` for a refusal, which this wire reports as a
 * stop reason rather than as content (handled by the caller).
 */
export function encodeContentBlock(part: OutputContentPart): Record<string, unknown> | null {
  switch (part.type) {
    case 'output_text':
      return { type: 'text', text: part.text };
    case 'tool_call':
      return {
        type: 'tool_use',
        id: part.id,
        name: part.name,
        input: toInputObject(part.arguments, part.raw_arguments),
      };
    case 'reasoning':
      return part.text === undefined && part.signature !== undefined
        ? { type: 'redacted_thinking', data: part.signature }
        : { type: 'thinking', thinking: part.text ?? '', signature: part.signature ?? '' };
    case 'refusal':
      return null;
  }
}

function toInputObject(args: unknown, raw: string | undefined): Record<string, unknown> {
  const direct = record(args);
  if (direct) return direct;
  if (raw !== undefined) {
    try {
      const parsed = record(JSON.parse(raw));
      if (parsed) return parsed;
    } catch {
      // fall through
    }
  }
  return {};
}

export function fromFinishReason(
  reason: HelixFinishReason | null,
  hasToolCall: boolean,
): string | null {
  if (hasToolCall) return 'tool_use';

  switch (reason) {
    case 'end_turn':
      return 'end_turn';
    case 'max_tokens':
      return 'max_tokens';
    case 'stop_sequence':
      return 'stop_sequence';
    case 'tool_use':
      return 'tool_use';
    case 'refusal':
    // The platform blocking and the model declining are one stop reason here.
    case 'content_filter':
      return 'refusal';
    case 'context_window_exceeded':
      return 'model_context_window_exceeded';
    case 'error':
    case null:
      return null;
    default:
      return 'end_turn';
  }
}
