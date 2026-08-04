/**
 * `/v1/responses` response ⇄ IR, both directions.
 *
 * The closest wire format to the IR — `created_at`, `output`, `output_text` and
 * even `usage.input_tokens` line up by name, because v0.1 took its vocabulary
 * from here.
 *
 * But it has a gap the other surface does not: **there is no `finish_reason`
 * anywhere.** Why generation stopped has to be reconstructed from `status`,
 * `incomplete_details.reason` and the shape of the output. So the same dialect
 * needs two different derivations for one IR field — which is a small preview of
 * why the IR keeps `finish_reason` explicit rather than trusting any provider.
 */

import { HelixObject } from '../../core/index.js';
import type {
  HelixFinishReason,
  HelixResponse,
  HelixResponseStatus,
  HelixUsage,
  OutputContentPart,
  OutputItem,
  OutputMessage,
  OutputToolCall,
  WireResponse,
} from '../../core/index.js';
import { PROVIDER, parseMaybeJson } from './shared.js';

/* ────────────────────────────── decode ────────────────────────────── */

export function decodeResponsesResponse(res: WireResponse): HelixResponse {
  const body = (res.body ?? {}) as Record<string, unknown>;
  const items = Array.isArray(body.output) ? body.output : [];

  const output = decodeOutput(items);
  const status = toStatus(body.status);

  const hasToolCall = output.some((item) =>
    item.content.some((p) => p.type === 'tool_call'),
  );
  const hasRefusal = output.some((item) =>
    item.content.some((p) => p.type === 'refusal'),
  );
  const incompleteReason = (
    body.incomplete_details as Record<string, unknown> | null | undefined
  )?.reason;

  return {
    id: typeof body.id === 'string' ? body.id : '',
    object: HelixObject.Response,
    created_at: typeof body.created_at === 'number' ? body.created_at : null,
    completed_at: null,
    status,
    finish_reason: toFinishReason(
      status,
      typeof incompleteReason === 'string' ? incompleteReason : undefined,
      hasToolCall,
      hasRefusal,
    ),
    error: body.error ?? null,
    model: typeof body.model === 'string' ? body.model : '',
    output,
    output_text: flattenOutputText(output),
    usage: decodeUsage(body.usage),
    metadata: { provider: PROVIDER, raw: res.body },
  };
}

/**
 * Folds output items into messages.
 *
 * Same flattening problem as the request side: `function_call` and `reasoning`
 * are siblings of the message rather than parts of it, so they get attached to
 * the assistant turn they belong to.
 */
function decodeOutput(items: unknown[]): OutputItem[] {
  const output: OutputMessage[] = [];

  const attach = (part: OutputContentPart, id: string) => {
    const last = output[output.length - 1];
    if (last) last.content.push(part);
    else {
      output.push({
        type: 'message',
        id,
        role: 'assistant',
        content: [part],
        status: 'completed',
      });
    }
  };

  for (const entry of items) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id : '';

    if (item.type === 'message') {
      output.push({
        type: 'message',
        // Real ids on this surface, unlike chat/completions where they are derived.
        id,
        role: 'assistant',
        content: decodeMessageContent(item.content),
        status:
          item.status === 'in_progress' || item.status === 'incomplete'
            ? item.status
            : 'completed',
      });
      continue;
    }

    if (item.type === 'function_call') {
      const call = decodeFunctionCall(item);
      if (call) attach(call, id);
      continue;
    }

    if (item.type === 'reasoning') {
      const part: OutputContentPart = { type: 'reasoning' };
      const summary = item.summary;
      if (Array.isArray(summary)) {
        const text = summary
          .map((s) =>
            typeof s === 'object' && s !== null
              ? String((s as Record<string, unknown>).text ?? '')
              : '',
          )
          .join('');
        if (text) part.text = text;
      }
      // Some models require this to be echoed back on the next turn.
      if (typeof item.encrypted_content === 'string') {
        part.signature = item.encrypted_content;
      }
      attach(part, id);
    }
  }

  return output;
}

function decodeMessageContent(content: unknown): OutputContentPart[] {
  if (!Array.isArray(content)) return [];

  const parts: OutputContentPart[] = [];
  for (const entry of content) {
    if (typeof entry !== 'object' || entry === null) continue;
    const part = entry as Record<string, unknown>;

    if (part.type === 'output_text' && typeof part.text === 'string') {
      parts.push({ type: 'output_text', text: part.text });
      continue;
    }
    if (part.type === 'refusal' && typeof part.refusal === 'string') {
      parts.push({ type: 'refusal', refusal: part.refusal });
    }
  }
  return parts;
}

function decodeFunctionCall(item: Record<string, unknown>): OutputToolCall | null {
  if (typeof item.name !== 'string') return null;

  // `call_id` is the correlation key a result will refer to; `id` identifies the
  // item itself. The IR keeps the former, matching the request side.
  const id =
    typeof item.call_id === 'string'
      ? item.call_id
      : typeof item.id === 'string'
        ? item.id
        : '';
  if (id === '') return null;

  const raw = typeof item.arguments === 'string' ? item.arguments : '';
  return {
    type: 'tool_call',
    id,
    name: item.name,
    arguments: parseMaybeJson(raw),
    raw_arguments: raw,
  };
}

function toStatus(status: unknown): HelixResponseStatus {
  if (
    status === 'completed' ||
    status === 'incomplete' ||
    status === 'in_progress' ||
    status === 'failed'
  ) {
    return status;
  }
  // `queued` means work not started; `cancelled` is a failure from the caller's
  // point of view.
  if (status === 'queued') return 'in_progress';
  if (status === 'cancelled') return 'failed';
  return 'completed';
}

/**
 * Reconstructs the finish reason this surface never sends.
 *
 * Order matters: the presence of a tool call or a refusal is more specific than
 * a status of `completed`, which is all the wire says in either case.
 */
function toFinishReason(
  status: HelixResponseStatus,
  incompleteReason: string | undefined,
  hasToolCall: boolean,
  hasRefusal: boolean,
): HelixFinishReason | null {
  if (status === 'in_progress') return null;
  if (status === 'failed') return 'error';

  if (hasToolCall) return 'tool_use';
  if (hasRefusal) return 'refusal';

  if (status === 'incomplete') {
    if (incompleteReason === 'max_output_tokens') return 'max_tokens';
    if (incompleteReason === 'content_filter') return 'content_filter';
    return 'max_tokens';
  }

  return 'end_turn';
}

/** Field names already match the IR here — asymmetry 8 does not apply. */
function decodeUsage(usage: unknown): HelixUsage {
  const empty: HelixUsage = {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
  };
  if (typeof usage !== 'object' || usage === null) return empty;

  const u = usage as Record<string, unknown>;
  const out: HelixUsage = {
    input_tokens: typeof u.input_tokens === 'number' ? u.input_tokens : 0,
    output_tokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
    total_tokens: typeof u.total_tokens === 'number' ? u.total_tokens : 0,
  };

  const inDetails = u.input_tokens_details as Record<string, unknown> | undefined;
  if (typeof inDetails?.cached_tokens === 'number') {
    out.input_tokens_details = { cached_tokens: inDetails.cached_tokens };
  }
  const outDetails = u.output_tokens_details as Record<string, unknown> | undefined;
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

export function encodeResponsesResponse(res: HelixResponse): WireResponse {
  const items: Record<string, unknown>[] = [];

  for (const item of res.output) {
    const messageParts: OutputContentPart[] = [];

    for (const part of item.content) {
      if (part.type === 'tool_call') {
        // Flush accumulated text first, so ordering survives.
        if (messageParts.length > 0) {
          items.push(encodeMessageItem(item, messageParts.splice(0)));
        }
        items.push({
          type: 'function_call',
          id: `fc_${part.id}`,
          call_id: part.id,
          name: part.name,
          arguments: part.raw_arguments ?? JSON.stringify(part.arguments),
          status: 'completed',
        });
        continue;
      }
      if (part.type === 'reasoning') {
        if (messageParts.length > 0) {
          items.push(encodeMessageItem(item, messageParts.splice(0)));
        }
        items.push({
          type: 'reasoning',
          id: `rs_${item.id}`,
          summary:
            part.text !== undefined
              ? [{ type: 'summary_text', text: part.text }]
              : [],
          ...(part.signature !== undefined && {
            encrypted_content: part.signature,
          }),
        });
        continue;
      }
      messageParts.push(part);
    }

    if (messageParts.length > 0) {
      items.push(encodeMessageItem(item, messageParts));
    }
  }

  const body: Record<string, unknown> = {
    id: res.id,
    object: 'response',
    created_at: res.created_at ?? 0,
    status: res.status,
    error: res.error,
    incomplete_details: encodeIncompleteDetails(res),
    model: res.model,
    output: items,
    output_text: res.output_text,
    usage: encodeUsage(res.usage),
  };

  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body,
  };
}

function encodeMessageItem(
  item: OutputItem,
  parts: OutputContentPart[],
): Record<string, unknown> {
  const content: Record<string, unknown>[] = [];

  for (const part of parts) {
    if (part.type === 'output_text') {
      content.push({ type: 'output_text', text: part.text, annotations: [] });
      continue;
    }
    if (part.type === 'refusal') {
      content.push({ type: 'refusal', refusal: part.refusal });
    }
  }

  return {
    id: item.id,
    type: 'message',
    status: item.status ?? 'completed',
    role: 'assistant',
    content,
  };
}

/**
 * Puts the finish reason back where this surface keeps it.
 *
 * Only `incomplete` carries one: a truncation or a filter. `tool_use`, `refusal`
 * and `end_turn` are all plain `completed` here, which is exactly the information
 * loss `toFinishReason` had to work around on the way in.
 */
function encodeIncompleteDetails(
  res: HelixResponse,
): Record<string, unknown> | null {
  if (res.status !== 'incomplete') return null;

  if (res.finish_reason === 'max_tokens') {
    return { reason: 'max_output_tokens' };
  }
  if (res.finish_reason === 'content_filter') {
    return { reason: 'content_filter' };
  }
  return null;
}

function encodeUsage(usage: HelixUsage): Record<string, unknown> {
  const out: Record<string, unknown> = {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
  };
  if (usage.input_tokens_details?.cached_tokens !== undefined) {
    out.input_tokens_details = {
      cached_tokens: usage.input_tokens_details.cached_tokens,
    };
  }
  if (usage.output_tokens_details?.reasoning_tokens !== undefined) {
    out.output_tokens_details = {
      reasoning_tokens: usage.output_tokens_details.reasoning_tokens,
    };
  }
  return out;
}
