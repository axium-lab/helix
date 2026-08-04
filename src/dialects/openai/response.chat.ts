/**
 * `chat/completions` response ⇄ IR, both directions.
 *
 * This is where asymmetries 3, 4 and 8 get resolved on the way back:
 *
 * - **3** — `finish_reason: "tool_calls"` is *not* trusted. The reason is derived
 *   from the parts, because Gemini reports the same event as `"STOP"` and the two
 *   have to produce the same IR.
 * - **4** — a refusal arrives as a text field with `finish_reason: "stop"`, which
 *   is corrected to `refusal`.
 * - **8** — `prompt_tokens` / `completion_tokens` become
 *   `input_tokens` / `output_tokens`.
 */

import { HelixObject } from '../../core/index.js';
import type {
  HelixFinishReason,
  HelixResponse,
  HelixResponseStatus,
  HelixUsage,
  OutputContentPart,
  OutputItem,
  OutputToolCall,
  WireResponse,
} from '../../core/index.js';
import { PROVIDER, parseMaybeJson } from './shared.js';

/* ────────────────────────────── decode ────────────────────────────── */

export function decodeChatResponse(res: WireResponse): HelixResponse {
  const body = (res.body ?? {}) as Record<string, unknown>;
  const choices = Array.isArray(body.choices) ? body.choices : [];

  const id = typeof body.id === 'string' ? body.id : '';
  const output: OutputItem[] = [];
  let firstFinish: string | undefined;

  for (const [index, entry] of choices.entries()) {
    if (typeof entry !== 'object' || entry === null) continue;
    const choice = entry as Record<string, unknown>;

    if (index === 0 && typeof choice.finish_reason === 'string') {
      firstFinish = choice.finish_reason;
    }

    const message = choice.message as Record<string, unknown> | undefined;
    if (!message) continue;

    output.push({
      type: 'message',
      // This surface gives messages no id of their own, so one is derived from
      // the response id. Deterministic, because dialects must stay pure.
      id: `${id}-${index}`,
      role: 'assistant',
      content: decodeContent(message),
      status: choice.finish_reason === 'length' ? 'incomplete' : 'completed',
    });
  }

  const hasToolCall = output.some((item) =>
    item.content.some((p) => p.type === 'tool_call'),
  );
  const hasRefusal = output.some((item) =>
    item.content.some((p) => p.type === 'refusal'),
  );

  return {
    id,
    object: HelixObject.Response,
    created_at: typeof body.created === 'number' ? body.created : null,
    completed_at: null,
    status: toStatus(firstFinish),
    finish_reason: toFinishReason(firstFinish, hasToolCall, hasRefusal),
    error: null,
    model: typeof body.model === 'string' ? body.model : '',
    output,
    output_text: flattenOutputText(output),
    usage: decodeUsage(body.usage),
    metadata: { provider: PROVIDER, raw: res.body },
  };
}

function decodeContent(message: Record<string, unknown>): OutputContentPart[] {
  const parts: OutputContentPart[] = [];

  if (typeof message.content === 'string' && message.content !== '') {
    parts.push({ type: 'output_text', text: message.content });
  }
  // A refusal comes with `content: null`, so it is not an either/or with text —
  // it is simply the other field that might be populated.
  if (typeof message.refusal === 'string' && message.refusal !== '') {
    parts.push({ type: 'refusal', refusal: message.refusal });
  }

  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const entry of calls) {
    if (typeof entry !== 'object' || entry === null) continue;
    const call = entry as Record<string, unknown>;
    if (call.type !== 'function' || typeof call.id !== 'string') continue;

    const fn = call.function as Record<string, unknown> | undefined;
    if (typeof fn?.name !== 'string') continue;

    const raw = typeof fn.arguments === 'string' ? fn.arguments : '';
    parts.push({
      type: 'tool_call',
      id: call.id,
      name: fn.name,
      arguments: parseMaybeJson(raw),
      raw_arguments: raw,
    });
  }

  return parts;
}

function toStatus(finishReason: string | undefined): HelixResponseStatus {
  if (finishReason === undefined || finishReason === null) return 'in_progress';
  // `length` and `content_filter` both mean "stopped before it was done".
  if (finishReason === 'length' || finishReason === 'content_filter') {
    return 'incomplete';
  }
  return 'completed';
}

/**
 * **Asymmetry 3 in action.** `hasToolCall` wins over whatever the provider said,
 * so a tool call produces `tool_use` here and on Gemini alike — where the field
 * would read `STOP`.
 *
 * **Asymmetry 4.** A refusal arrives with `finish_reason: "stop"`; the presence
 * of the refusal is the more specific fact, so it takes precedence.
 */
function toFinishReason(
  finishReason: string | undefined,
  hasToolCall: boolean,
  hasRefusal: boolean,
): HelixFinishReason | null {
  if (hasToolCall) return 'tool_use';
  if (hasRefusal) return 'refusal';

  switch (finishReason) {
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'content_filter';
    case undefined:
      return null;
    default:
      return 'end_turn';
  }
}

function decodeUsage(usage: unknown): HelixUsage {
  const empty: HelixUsage = {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
  };
  if (typeof usage !== 'object' || usage === null) return empty;

  const u = usage as Record<string, unknown>;
  const out: HelixUsage = {
    input_tokens: typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0,
    output_tokens:
      typeof u.completion_tokens === 'number' ? u.completion_tokens : 0,
    total_tokens: typeof u.total_tokens === 'number' ? u.total_tokens : 0,
  };

  const inDetails = u.prompt_tokens_details as Record<string, unknown> | undefined;
  if (typeof inDetails?.cached_tokens === 'number') {
    out.input_tokens_details = { cached_tokens: inDetails.cached_tokens };
  }
  const outDetails = u.completion_tokens_details as
    | Record<string, unknown>
    | undefined;
  if (typeof outDetails?.reasoning_tokens === 'number') {
    out.output_tokens_details = { reasoning_tokens: outDetails.reasoning_tokens };
  }

  return out;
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

export function encodeChatResponse(res: HelixResponse): WireResponse {
  const choices = res.output.map((item, index) => {
    const text = item.content
      .filter((p): p is Extract<OutputContentPart, { type: 'output_text' }> =>
        p.type === 'output_text',
      )
      .map((p) => p.text)
      .join('');
    const refusal = item.content.find((p) => p.type === 'refusal');
    const calls = item.content.filter(
      (p): p is OutputToolCall => p.type === 'tool_call',
    );

    const message: Record<string, unknown> = { role: 'assistant' };
    // `null` when there is no text, which is what OpenAI sends for a tool-only
    // or refused turn — confirmed by the captured fixtures.
    message.content = text === '' ? null : text;
    message.refusal =
      refusal && refusal.type === 'refusal' ? refusal.refusal : null;

    if (calls.length > 0) {
      message.tool_calls = calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: {
          name: c.name,
          arguments: c.raw_arguments ?? JSON.stringify(c.arguments),
        },
      }));
    }

    return {
      index,
      message,
      logprobs: null,
      finish_reason: fromFinishReason(res.finish_reason, calls.length > 0),
    };
  });

  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: {
      id: res.id,
      object: 'chat.completion',
      created: res.created_at ?? 0,
      model: res.model,
      choices,
      usage: encodeUsage(res.usage),
    },
  };
}

/**
 * `tool_use` becomes `tool_calls`, but only when this choice actually carries
 * calls: with `n > 1` the IR holds one finish reason while individual choices may
 * differ, and claiming `tool_calls` on a choice without any would be a lie the
 * client's SDK would trip over.
 */
function fromFinishReason(
  reason: HelixFinishReason | null,
  hasToolCall: boolean,
): string | null {
  if (hasToolCall) return 'tool_calls';

  switch (reason) {
    case 'max_tokens':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    case 'tool_use':
      return 'tool_calls';
    // A refusal is reported as a normal stop plus a populated `refusal` field —
    // OpenAI has no distinct finish reason for it.
    case 'refusal':
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'error':
    case null:
      return null;
    default:
      return 'stop';
  }
}

function encodeUsage(usage: HelixUsage): Record<string, unknown> {
  const out: Record<string, unknown> = {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
  };
  if (usage.input_tokens_details?.cached_tokens !== undefined) {
    out.prompt_tokens_details = {
      cached_tokens: usage.input_tokens_details.cached_tokens,
    };
  }
  if (usage.output_tokens_details?.reasoning_tokens !== undefined) {
    out.completion_tokens_details = {
      reasoning_tokens: usage.output_tokens_details.reasoning_tokens,
    };
  }
  return out;
}
