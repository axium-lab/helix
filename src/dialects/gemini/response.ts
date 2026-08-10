/**
 * Gemini generation response ⇄ IR, both directions.
 *
 * The three response asymmetries all bite here, and two of them are the reason
 * the IR is shaped the way it is:
 *
 * - **3** — `finishReason` stays `"STOP"` for a tool call. The only evidence is a
 *   `functionCall` part, so the reason is derived from the parts. This is the
 *   asymmetry that proves a provider's finish reason can never be trusted.
 * - **4** — a safety block returns a candidate with **no `content` key at all**,
 *   so `output` is empty and the refusal fact lives only in `finish_reason`.
 * - **8** — `promptTokenCount` / `candidatesTokenCount` become
 *   `input_tokens` / `output_tokens`, with `0` defaults because Gemini omits
 *   fields rather than sending zeros.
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
import { PROVIDER } from './shared.js';

/* ────────────────────────────── decode ────────────────────────────── */

/** Same purity constraint as the request side: ids derived from position. */
function synthesiseId(candidateIndex: number, partIndex: number): string {
  return `call_gemini_${candidateIndex}_${partIndex}`;
}

export function decodeGenerateResponse(
  res: WireResponse,
  requestedModel: string,
): HelixResponse {
  const body = (res.body ?? {}) as Record<string, unknown>;
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];

  const output: OutputItem[] = [];
  let firstFinish: string | undefined;

  for (const [index, entry] of candidates.entries()) {
    if (typeof entry !== 'object' || entry === null) continue;
    const candidate = entry as Record<string, unknown>;

    if (index === 0 && typeof candidate.finishReason === 'string') {
      firstFinish = candidate.finishReason;
    }

    // **Asymmetry 4.** A blocked candidate has no `content` whatsoever, so there
    // is nothing to build a message from — and that is a valid response, not an
    // error.
    const content = candidate.content as Record<string, unknown> | undefined;
    if (content === undefined) continue;

    const parts = decodeParts(
      Array.isArray(content.parts) ? content.parts : [],
      index,
    );
    if (parts.length === 0) continue;

    output.push({
      type: 'message',
      // Gemini sends no message ids, so one is derived from the response id.
      id: `${typeof body.responseId === 'string' ? body.responseId : ''}-${index}`,
      role: 'assistant',
      content: parts,
      status: candidate.finishReason === 'MAX_TOKENS' ? 'incomplete' : 'completed',
    });
  }

  const hasToolCall = output.some((item) =>
    item.content.some((p) => p.type === 'tool_call'),
  );

  return {
    // `responseId`, not `id` — and it is absent on older models.
    id: typeof body.responseId === 'string' ? body.responseId : '',
    object: HelixObject.Response,
    // Gemini sends no timestamp at all, which is why the IR allows null.
    created_at: null,
    completed_at: null,
    status: toStatus(firstFinish, output.length),
    finish_reason: toFinishReason(firstFinish, hasToolCall),
    error: null,
    // `modelVersion` when present; otherwise what was asked for, since the body
    // has no other trace of it.
    model:
      typeof body.modelVersion === 'string' ? body.modelVersion : requestedModel,
    output,
    output_text: flattenOutputText(output),
    usage: decodeUsage(body.usageMetadata),
    metadata: { provider: PROVIDER, raw: res.body },
  };
}

function decodeParts(
  parts: unknown[],
  candidateIndex: number,
): OutputContentPart[] {
  const decoded: OutputContentPart[] = [];

  for (const [partIndex, rawPart] of parts.entries()) {
    if (typeof rawPart !== 'object' || rawPart === null) continue;
    const part = rawPart as Record<string, unknown>;

    if (typeof part.functionCall === 'object' && part.functionCall !== null) {
      const call = part.functionCall as Record<string, unknown>;
      if (typeof call.name !== 'string') continue;

      const toolCall: OutputToolCall = {
        type: 'tool_call',
        id:
          typeof call.id === 'string' && call.id !== ''
            ? call.id
            : synthesiseId(candidateIndex, partIndex),
        name: call.name,
        // An object on the wire, so there is no verbatim string to keep.
        arguments: call.args ?? {},
      };

      // **Off the part, not off `call`.** `thoughtSignature` is a sibling key of
      // `functionCall`, which is exactly why it used to be missed: every other
      // field in this branch comes from one level deeper. Dropping it makes the
      // next turn a 400.
      if (typeof part.thoughtSignature === 'string') {
        toolCall.signature = part.thoughtSignature;
      }

      decoded.push(toolCall);
      continue;
    }

    if (typeof part.text === 'string') {
      // Gemini 2.5+ marks reasoning by flagging the part rather than by using a
      // distinct field.
      if (part.thought === true) {
        const reasoning: OutputContentPart = { type: 'reasoning', text: part.text };
        if (typeof part.thoughtSignature === 'string') {
          reasoning.signature = part.thoughtSignature;
        }
        decoded.push(reasoning);
        continue;
      }
      decoded.push({ type: 'output_text', text: part.text });
    }
  }

  return decoded;
}

function toStatus(
  finishReason: string | undefined,
  outputCount: number,
): HelixResponseStatus {
  if (finishReason === undefined) {
    return outputCount === 0 ? 'failed' : 'in_progress';
  }
  switch (finishReason) {
    case 'STOP':
      return 'completed';
    case 'MAX_TOKENS':
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'incomplete';
    default:
      return 'completed';
  }
}

/**
 * **Asymmetry 3.** `hasToolCall` overrides everything, because Gemini reports a
 * tool call as `STOP` and OpenAI reports the identical event as `tool_calls`. The
 * two must produce the same IR, so neither provider's field can be authoritative.
 *
 * `SAFETY` maps to `content_filter` rather than `refusal`: it is the platform
 * blocking, not the model declining, and it arrives with no text.
 */
function toFinishReason(
  finishReason: string | undefined,
  hasToolCall: boolean,
): HelixFinishReason | null {
  if (hasToolCall) return 'tool_use';

  switch (finishReason) {
    case 'STOP':
      return 'end_turn';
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
    input_tokens:
      typeof u.promptTokenCount === 'number' ? u.promptTokenCount : 0,
    // Absent entirely on a safety block, since nothing was generated. This is
    // why the IR makes the counts required with a 0 default.
    output_tokens:
      typeof u.candidatesTokenCount === 'number' ? u.candidatesTokenCount : 0,
    total_tokens: typeof u.totalTokenCount === 'number' ? u.totalTokenCount : 0,
  };

  if (typeof u.cachedContentTokenCount === 'number') {
    out.input_tokens_details = { cached_tokens: u.cachedContentTokenCount };
  }
  if (typeof u.thoughtsTokenCount === 'number') {
    out.output_tokens_details = { reasoning_tokens: u.thoughtsTokenCount };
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

export function encodeGenerateResponse(res: HelixResponse): WireResponse {
  const candidates = res.output.map((item, index) => {
    const parts: Record<string, unknown>[] = [];

    for (const part of item.content) {
      if (part.type === 'output_text') {
        parts.push({ text: part.text });
        continue;
      }
      if (part.type === 'reasoning') {
        // Reasoning is a flagged text part, not a separate field.
        if (part.text !== undefined) {
          parts.push({
            text: part.text,
            thought: true,
            ...(part.signature !== undefined && {
              thoughtSignature: part.signature,
            }),
          });
        }
        continue;
      }
      if (part.type === 'tool_call') {
        parts.push({
          // No `id`: Gemini ignores it and correlates by name (**asymmetry 1**).
          functionCall: { name: part.name, args: part.arguments ?? {} },
          // Sibling of `functionCall`, like the wire has it — the same placement
          // the reasoning branch above uses.
          ...(part.signature !== undefined && {
            thoughtSignature: part.signature,
          }),
        });
        continue;
      }
      // A refusal has no representation here: Gemini conveys it through
      // finishReason with no content. It is reported below instead.
    }

    const hasToolCall = item.content.some((p) => p.type === 'tool_call');

    return {
      content: { parts, role: 'model' },
      finishReason: fromFinishReason(res.finish_reason, hasToolCall),
      index,
    };
  });

  const body: Record<string, unknown> = {
    candidates,
    usageMetadata: encodeUsage(res.usage),
  };

  if (res.model !== '') body.modelVersion = res.model;
  if (res.id !== '') body.responseId = res.id;

  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body,
  };
}

/**
 * Note the asymmetry running the other way: `tool_use` becomes `STOP`, because
 * that is genuinely what Gemini sends. The information is not lost — the
 * `functionCall` part is still there for `decode` to re-derive it from, which is
 * exactly how this dialect reads its own output.
 */
function fromFinishReason(
  reason: HelixFinishReason | null,
  hasToolCall: boolean,
): string | null {
  if (hasToolCall) return 'STOP';

  switch (reason) {
    case 'max_tokens':
      return 'MAX_TOKENS';
    case 'content_filter':
      return 'SAFETY';
    case 'error':
      return 'MALFORMED_FUNCTION_CALL';
    case 'tool_use':
      return 'STOP';
    // Gemini has no distinct value for a model-authored refusal.
    case 'refusal':
    case 'end_turn':
    case 'stop_sequence':
      return 'STOP';
    case null:
      return null;
    default:
      return 'STOP';
  }
}

function encodeUsage(usage: HelixUsage): Record<string, unknown> {
  const out: Record<string, unknown> = {
    promptTokenCount: usage.input_tokens,
    candidatesTokenCount: usage.output_tokens,
    totalTokenCount: usage.total_tokens,
  };
  if (usage.input_tokens_details?.cached_tokens !== undefined) {
    out.cachedContentTokenCount = usage.input_tokens_details.cached_tokens;
  }
  if (usage.output_tokens_details?.reasoning_tokens !== undefined) {
    out.thoughtsTokenCount = usage.output_tokens_details.reasoning_tokens;
  }
  return out;
}
