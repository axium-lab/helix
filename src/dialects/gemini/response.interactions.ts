/**
 * Interactions response ⇄ IR, both directions.
 *
 * Where `response.ts` has to *derive* almost everything, this surface states it:
 *
 * - **Asymmetry 3 is gone.** `status: 'requires_action'` says a tool call is
 *   pending, instead of `generateContent`'s `STOP` that means nothing of the
 *   sort. The finish reason is still derived from the steps rather than trusted,
 *   because the IR's contract says it must be and because `requires_action` is
 *   not the only way a tool call arrives.
 * - **Asymmetry 1 is gone.** Tool calls carry a real `id`, so nothing is
 *   synthesised.
 * - **Ids and timestamps exist.** `id`, `created` and `updated` are all present,
 *   where `generateContent` sends `responseId` at best and never a timestamp.
 *
 * What replaces them is a flat `steps` array in place of
 * `candidates[].content.parts[]`, and a `usage` block that counts differently.
 *
 * ⚠️ `output_text` is **not** read even though the payload appears to have one:
 * the SDK adds that field client-side and a raw REST body has no such key. Text
 * comes from the steps.
 */

import { HelixObject } from '../../core/index.js';
import type {
  HelixFinishReason,
  HelixResponse,
  HelixResponseStatus,
  HelixUsage,
  OutputContentPart,
  OutputItem,
  WireResponse,
} from '../../core/index.js';
import { PROVIDER } from './shared.js';

/* ────────────────────────────── decode ────────────────────────────── */

export function decodeInteractionsResponse(
  res: WireResponse,
  requestedModel: string,
): HelixResponse {
  const body = (res.body ?? {}) as Record<string, unknown>;
  const steps = Array.isArray(body.steps) ? body.steps : [];

  const content = decodeSteps(steps);
  const status = String(body.status ?? '');

  // One message, unlike `generateContent`'s per-candidate list: this surface has
  // no `candidateCount`, so there is never more than one.
  const output: OutputItem[] =
    content.length > 0
      ? [
          {
            type: 'message',
            id: typeof body.id === 'string' ? body.id : '',
            role: 'assistant',
            content,
            status: status === 'incomplete' ? 'incomplete' : 'completed',
          },
        ]
      : [];

  const hasToolCall = content.some((part) => part.type === 'tool_call');

  return {
    id: typeof body.id === 'string' ? body.id : '',
    object: HelixObject.Response,
    created_at: toEpochSeconds(body.created),
    // `updated` is when the resource last changed, which for a finished
    // interaction is when it completed.
    completed_at: isTerminal(status) ? toEpochSeconds(body.updated) : null,
    status: toStatus(status),
    finish_reason: toFinishReason(status, hasToolCall),
    error: body.error ?? null,
    model: typeof body.model === 'string' ? body.model : requestedModel,
    output,
    output_text: flattenOutputText(content),
    usage: decodeUsage(body.usage),
    metadata: { provider: PROVIDER, raw: res.body },
  };
}

/**
 * ISO 8601 → unix seconds, the unit the IR uses.
 *
 * `Date.parse` reads no clock, so this stays as pure and deterministic as the
 * dialect contract requires.
 */
function toEpochSeconds(value: unknown): number | null {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

function isTerminal(status: string): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'incomplete'
  );
}

/**
 * Flattens the steps into one message's worth of content parts.
 *
 * Only the model-authored steps become output. `function_result` and the native
 * `*_result` steps are echoes of work already reported — they belong to the
 * conversation, not to this turn's answer — and the IR has no output arm for
 * them.
 */
function decodeSteps(steps: unknown[]): OutputContentPart[] {
  const parts: OutputContentPart[] = [];

  for (const entry of steps) {
    if (typeof entry !== 'object' || entry === null) continue;
    const step = entry as Record<string, unknown>;

    if (step.type === 'model_output') {
      const contents = Array.isArray(step.content) ? step.content : [];
      for (const item of contents) {
        if (typeof item !== 'object' || item === null) continue;
        const content = item as Record<string, unknown>;
        if (content.type === 'text' && typeof content.text === 'string') {
          parts.push({ type: 'output_text', text: content.text });
        }
      }
      continue;
    }

    if (step.type === 'thought') {
      // A step of its own here, with the signature as a first-class field —
      // rather than `generateContent`'s text part flagged `thought: true` with a
      // sibling `thoughtSignature`.
      const reasoning: OutputContentPart = { type: 'reasoning' };
      const summary = Array.isArray(step.summary) ? step.summary : [];
      const text = summary
        .map((item) =>
          typeof item === 'object' && item !== null
            ? String((item as Record<string, unknown>).text ?? '')
            : '',
        )
        .join('');
      if (text !== '') reasoning.text = text;
      if (typeof step.signature === 'string') reasoning.signature = step.signature;
      parts.push(reasoning);
      continue;
    }

    if (step.type === 'function_call') {
      if (typeof step.name !== 'string') continue;
      parts.push({
        type: 'tool_call',
        // A real id, so asymmetry 1 does not apply on this surface.
        id: typeof step.id === 'string' ? step.id : '',
        name: step.name,
        arguments: step.arguments ?? {},
      });
    }
  }

  return parts;
}

function toStatus(status: string): HelixResponseStatus {
  switch (status) {
    case 'in_progress':
      return 'in_progress';
    case 'incomplete':
      return 'incomplete';
    case 'failed':
    // The IR collapses `cancelled` into `failed` — see `HelixResponseStatus`.
    case 'cancelled':
      return 'failed';
    // `requires_action` means the model is waiting on a tool result. The IR
    // records that in `finish_reason: 'tool_use'`, exactly as it does for every
    // other provider, so the status is the ordinary `completed`.
    case 'requires_action':
    case 'completed':
      return 'completed';
    default:
      return 'completed';
  }
}

function toFinishReason(
  status: string,
  hasToolCall: boolean,
): HelixFinishReason | null {
  // Derived from the steps, never from the status alone: a `completed`
  // interaction can still carry a `function_call`, and the IR's contract is that
  // no provider's own field is authoritative here.
  if (hasToolCall) return 'tool_use';

  switch (status) {
    case 'completed':
      return 'end_turn';
    case 'incomplete':
      return 'max_tokens';
    case 'failed':
    case 'cancelled':
      return 'error';
    case 'in_progress':
      return null;
    default:
      return 'end_turn';
  }
}

/**
 * Interactions counts with explicit totals rather than
 * `promptTokenCount`/`candidatesTokenCount`, and adds a per-modality breakdown
 * that has no home in the IR — it stays reachable through `metadata.raw`, the
 * same decision `response.ts` documents for `promptTokensDetails`.
 */
function decodeUsage(usage: unknown): HelixUsage {
  const empty: HelixUsage = {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
  };
  if (typeof usage !== 'object' || usage === null) return empty;

  const u = usage as Record<string, unknown>;
  const out: HelixUsage = {
    input_tokens:
      typeof u.total_input_tokens === 'number' ? u.total_input_tokens : 0,
    output_tokens:
      typeof u.total_output_tokens === 'number' ? u.total_output_tokens : 0,
    total_tokens: typeof u.total_tokens === 'number' ? u.total_tokens : 0,
  };

  if (typeof u.total_cached_tokens === 'number') {
    out.input_tokens_details = { cached_tokens: u.total_cached_tokens };
  }
  if (typeof u.total_thought_tokens === 'number') {
    out.output_tokens_details = { reasoning_tokens: u.total_thought_tokens };
  }

  return out;
}

function flattenOutputText(content: OutputContentPart[]): string {
  return content
    .filter((p): p is Extract<OutputContentPart, { type: 'output_text' }> =>
      p.type === 'output_text',
    )
    .map((p) => p.text)
    .join('');
}

/* ────────────────────────────── encode ────────────────────────────── */

export function encodeInteractionsResponse(res: HelixResponse): WireResponse {
  const steps: Record<string, unknown>[] = [];

  for (const item of res.output) {
    const texts: Record<string, unknown>[] = [];

    for (const part of item.content) {
      if (part.type === 'output_text') {
        texts.push({ type: 'text', text: part.text });
        continue;
      }

      if (part.type === 'reasoning') {
        // Flushed first so the thought precedes the output it explains, which is
        // the order the API emits.
        const thought: Record<string, unknown> = { type: 'thought' };
        if (part.text !== undefined) {
          thought.summary = [{ type: 'text', text: part.text }];
        }
        if (part.signature !== undefined) thought.signature = part.signature;
        steps.push(thought);
        continue;
      }

      if (part.type === 'tool_call') {
        if (texts.length > 0) {
          steps.push({ type: 'model_output', content: [...texts] });
          texts.length = 0;
        }
        steps.push({
          type: 'function_call',
          id: part.id,
          name: part.name,
          arguments: part.arguments ?? {},
        });
        continue;
      }

      // A refusal has no step of its own; like `generateContent`, it is conveyed
      // by the status rather than by content.
    }

    if (texts.length > 0) steps.push({ type: 'model_output', content: texts });
  }

  const hasToolCall = res.output.some((item) =>
    item.content.some((p) => p.type === 'tool_call'),
  );

  const body: Record<string, unknown> = {
    id: res.id,
    object: 'interaction',
    status: fromStatus(res.status, hasToolCall),
    steps,
    usage: encodeUsage(res.usage),
  };

  if (res.model !== '') body.model = res.model;
  const created = fromEpochSeconds(res.created_at);
  if (created) body.created = created;
  const updated = fromEpochSeconds(res.completed_at ?? res.created_at);
  if (updated) body.updated = updated;

  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body,
  };
}

function fromEpochSeconds(seconds: number | null): string | null {
  if (seconds === null) return null;
  // Second precision, matching what the API emits (`2025-11-26T12:25:15Z`).
  return `${new Date(seconds * 1000).toISOString().slice(0, 19)}Z`;
}

/**
 * `requires_action` is reconstructed from the pending tool call, which is the
 * information the IR actually kept — `toStatus` folded the distinction into
 * `finish_reason` on the way in, and this reads it back out.
 */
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
  if (usage.output_tokens_details?.reasoning_tokens !== undefined) {
    out.total_thought_tokens = usage.output_tokens_details.reasoning_tokens;
  }
  return out;
}

/**
 * `DELETE /v1beta/interactions/{id}` answers with an empty body, so the id has to
 * come from the request — the same shape and the same reason as `files.delete`.
 */
export function decodeInteractionsDelete(id: string): {
  id: string;
  deleted: true;
} {
  return { id, deleted: true };
}

export function encodeInteractionsDelete(): WireResponse {
  return { status: 200, headers: {}, body: undefined };
}
