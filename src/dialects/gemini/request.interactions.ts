/**
 * Interactions request ⇄ IR, both directions.
 *
 * The counterpart of `request.ts`, and it fights a different battle. That file
 * fights Gemini's disagreements with OpenAI about *naming*; this one fights a
 * disagreement about *shape*.
 *
 * ## The structural mismatch
 *
 * `generateContent` and the IR agree on the outline: a conversation is a list of
 * turns, each with a role and a list of parts, and a tool call is a part inside a
 * turn. Interactions flattens that. A conversation is a list of `Step`s where a
 * tool call is a step of its **own**, a sibling of the turns rather than a child:
 *
 * ```
 *  IR                                   Interactions
 *  ──                                   ────────────
 *  { role: 'assistant', content: [      { type: 'model_output', content: [ … ] }
 *      input_text,                 →    { type: 'function_call', id, name, … }
 *      tool_call,                       { type: 'function_call', id, name, … }
 *      tool_call ] }
 * ```
 *
 * So encoding **flattens** (one message can produce several steps) and decoding
 * **regroups** (several steps can collapse into one message). Neither direction
 * is 1:1, which is the whole reason this file is not a rename of `request.ts`.
 *
 * ## What this surface gives back, and what it takes away
 *
 * Gives back: tool calls carry a real `id` (asymmetry 1 disappears — no more
 * synthesised ids), and the model and `stream` return to the body where every
 * other provider keeps them.
 *
 * Takes away: **every sampling control**. `generation_config` has no
 * `temperature`, `top_p`, `top_k`, `candidate_count` or penalties — verified
 * against both the OpenAPI document and the SDK's types, where the only three
 * ocurrences of "temperature" are inside example prompts. A request carrying them
 * cannot be expressed here, so each one warns.
 */

import { HelixError } from '../../core/index.js';
import type {
  EncodeOptions,
  HelixRequest,
  HelixResponseFormat,
  HelixTool,
  HelixToolChoice,
  HelixWarning,
  InputContentPart,
  InputMessage,
  InputToolCall,
} from '../../core/index.js';
import {
  createWarner,
  parseMaybeJson,
  sanitiseSchema,
  PROVIDER,
} from './shared.js';
import type { Warn } from './shared.js';

/**
 * Steps the IR has no place for, kept verbatim under `passthrough` so a
 * same-surface round trip does not quietly shorten the conversation.
 *
 * The IR's `InputContentPart` has no reasoning arm and no native-tool arm, so a
 * `thought` step (which carries the `signature` the backend validates) and a
 * `google_search_call` step would both otherwise vanish. That is a gap in the IR
 * rather than in this dialect — OpenAI's `/v1/responses` reasoning items have the
 * same problem — and widening the IR was explicitly out of scope, so they are
 * parked here with the index they held.
 *
 * Namespaced with a `__gemini` prefix because `passthrough` is a flat bag shared
 * with genuinely unknown top-level fields, and this key is ours.
 */
const UNMAPPED_STEPS_KEY = '__gemini_unmapped_steps';

/** Native tools (`google_search`, `code_execution`, …), parked for the same reason. */
const NATIVE_TOOLS_KEY = '__gemini_native_tools';

/**
 * `type` values that mark an array as `Step[]` rather than `Content[]`.
 *
 * `input` accepts `string | Content | Content[] | Step[] | Turn[]`, and the two
 * array forms are told apart only by the discriminator of their first element.
 * The two sets are disjoint, but they share the *field name*, so the check has to
 * be explicit rather than a heuristic.
 */
const STEP_TYPES = new Set([
  'user_input',
  'model_output',
  'thought',
  'function_call',
  'function_result',
  'code_execution_call',
  'code_execution_result',
  'url_context_call',
  'url_context_result',
  'google_search_call',
  'google_search_result',
  'file_search_call',
  'file_search_result',
  'google_maps_call',
  'google_maps_result',
  'mcp_server_tool_call',
  'mcp_server_tool_result',
]);

/** The steps this dialect can express in the IR. Everything else is parked. */
const MAPPED_STEP_TYPES = new Set([
  'user_input',
  'model_output',
  'thought',
  'function_call',
  'function_result',
]);

/* ────────────────────────────── decode ────────────────────────────── */

export interface DecodedInteractionsBody {
  request: HelixRequest;
  /** From the body on this surface, not from the verb or a query parameter. */
  stream: boolean;
}

export function decodeInteractionsBody(body: unknown): DecodedInteractionsBody {
  if (typeof body !== 'object' || body === null) {
    throw new HelixError({
      category: 'invalid_request',
      message: 'Request body must be a JSON object.',
      provider: PROVIDER,
    });
  }

  const b = body as Record<string, unknown>;

  if (b.input === undefined || b.input === null) {
    throw new HelixError({
      category: 'invalid_request',
      message: "Missing required field: 'input'.",
      provider: PROVIDER,
    });
  }
  // `agent` is the documented alternative to `model`, but the IR has no concept
  // of an agent run, so a request for one cannot be represented rather than
  // being silently downgraded to a model call.
  if (typeof b.model !== 'string' || b.model === '') {
    const forAgent = typeof b.agent === 'string' && b.agent !== '';
    throw new HelixError({
      category: 'invalid_request',
      message: forAgent
        ? `Agent interactions ('${b.agent as string}') are not supported; only 'model' interactions are.`
        : "Missing required field: 'model'.",
      provider: PROVIDER,
    });
  }

  const { messages, unmapped } = decodeInput(b.input);

  const request: HelixRequest = {
    // Back in the body on this surface, unlike `generateContent` (asymmetry 7).
    model: stripModelsPrefix(b.model),
    input: messages,
  };

  // A plain string here, not a `Content` with parts — simpler than
  // `generateContent`'s `systemInstruction`, and a straight assignment.
  if (typeof b.system_instruction === 'string') {
    request.instructions = b.system_instruction;
  }

  if (typeof b.store === 'boolean') request.store = b.store;
  if (typeof b.background === 'boolean') request.background = b.background;
  if (typeof b.previous_interaction_id === 'string') {
    request.previous_response_id = b.previous_interaction_id;
  }

  const { tools, native } = decodeTools(b.tools);
  if (tools) request.tools = tools;

  applyGenerationConfig(request, b.generation_config);

  const format = decodeResponseFormat(b.response_format);
  if (format) request.text = { format };

  const passthrough = collectPassthrough(b, unmapped, native);
  if (passthrough) request.passthrough = passthrough;

  return { request, stream: b.stream === true };
}

/**
 * `models/gemini-3.6-flash` → `gemini-3.6-flash`.
 *
 * The docs show both forms accepted in the body; the IR keeps the bare id so
 * `model` stays comparable with OpenAI's, exactly as `routes.ts` does for the
 * older surface.
 */
function stripModelsPrefix(model: string): string {
  return model.startsWith('models/') ? model.slice('models/'.length) : model;
}

interface DecodedInput {
  messages: InputMessage[];
  /** Steps with no IR representation, with the index they held. */
  unmapped: { index: number; step: unknown }[];
}

function decodeInput(input: unknown): DecodedInput {
  if (typeof input === 'string') {
    return { messages: [userMessage([{ type: 'input_text', text: input }])], unmapped: [] };
  }

  if (!Array.isArray(input)) {
    // A single bare `Content`.
    const part = decodeContent(input);
    return { messages: part ? [userMessage([part])] : [], unmapped: [] };
  }

  if (isStepArray(input)) return decodeSteps(input);

  // `Content[]` and `Turn[]` both collapse into turns; a `Content[]` is the
  // shorthand for "one user turn, possibly multimodal".
  if (isTurnArray(input)) return { messages: decodeTurns(input), unmapped: [] };

  const parts = input
    .map((entry) => decodeContent(entry))
    .filter((part): part is InputContentPart => part !== null);
  return { messages: parts.length > 0 ? [userMessage(parts)] : [], unmapped: [] };
}

function userMessage(content: InputContentPart[]): InputMessage {
  return { role: 'user', content };
}

function isStepArray(input: unknown[]): boolean {
  const first = input.find((e) => typeof e === 'object' && e !== null);
  if (first === undefined) return false;
  return STEP_TYPES.has(String((first as Record<string, unknown>).type));
}

function isTurnArray(input: unknown[]): boolean {
  const first = input.find((e) => typeof e === 'object' && e !== null);
  if (first === undefined) return false;
  const entry = first as Record<string, unknown>;
  return entry.type === undefined && typeof entry.role === 'string';
}

/** `{ role, content }` — the same shape `generateContent` uses, minus `parts`. */
function decodeTurns(turns: unknown[]): InputMessage[] {
  const messages: InputMessage[] = [];

  for (const entry of turns) {
    if (typeof entry !== 'object' || entry === null) continue;
    const turn = entry as Record<string, unknown>;

    const content =
      typeof turn.content === 'string'
        ? [{ type: 'input_text' as const, text: turn.content }]
        : Array.isArray(turn.content)
          ? turn.content
              .map((c) => decodeContent(c))
              .filter((p): p is InputContentPart => p !== null)
          : [];

    if (content.length === 0) continue;
    messages.push({
      role: turn.role === 'model' ? 'assistant' : 'user',
      content,
    });
  }
  return messages;
}

/**
 * The regrouping half: a flat `Step[]` back into role-tagged messages.
 *
 * A `function_call` belongs to the assistant turn that produced it and a
 * `function_result` to the user turn that answers it, so consecutive steps of the
 * same side merge into one message rather than each opening its own. Without
 * that, `[model_output, function_call]` would decode as two assistant messages
 * and re-encode as two `model_output`s, which is not what arrived.
 */
function decodeSteps(steps: unknown[]): DecodedInput {
  const messages: InputMessage[] = [];
  const unmapped: { index: number; step: unknown }[] = [];

  const appendTo = (role: 'user' | 'assistant', part: InputContentPart): void => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(part);
    else messages.push({ role, content: [part] });
  };

  for (const [index, entry] of steps.entries()) {
    if (typeof entry !== 'object' || entry === null) continue;
    const step = entry as Record<string, unknown>;
    const type = String(step.type);

    if (!MAPPED_STEP_TYPES.has(type)) {
      unmapped.push({ index, step: entry });
      continue;
    }

    if (type === 'user_input' || type === 'model_output') {
      const role = type === 'model_output' ? 'assistant' : 'user';
      const contents = Array.isArray(step.content) ? step.content : [];
      const parts = contents
        .map((c) => decodeContent(c))
        .filter((p): p is InputContentPart => p !== null);
      // A new message rather than appending: a turn boundary is explicit here,
      // unlike the implicit ones the tool steps rely on.
      if (parts.length > 0) messages.push({ role, content: parts });
      continue;
    }

    if (type === 'thought') {
      // Belongs to the assistant turn that produced it, and must survive: without
      // the signature, replaying the tool call below is a 400.
      const reasoning: InputContentPart = { type: 'reasoning' };
      const text = joinText(step.summary);
      if (text !== '') reasoning.text = text;
      if (typeof step.signature === 'string') reasoning.signature = step.signature;
      appendTo('assistant', reasoning);
      continue;
    }

    if (type === 'function_call') {
      if (typeof step.name !== 'string') continue;
      const call: InputToolCall = {
        type: 'tool_call',
        // **Asymmetry 1 does not apply here.** Interactions assigns a real id, so
        // nothing has to be synthesised and nothing has to be matched by name.
        id: typeof step.id === 'string' ? step.id : '',
        name: step.name,
        arguments: step.arguments ?? {},
      };
      appendTo('assistant', call);
      continue;
    }

    // function_result
    if (typeof step.call_id !== 'string') continue;
    const result: InputContentPart = {
      type: 'tool_result',
      tool_call_id: step.call_id,
      content: step.result ?? null,
    };
    if (typeof step.name === 'string') result.name = step.name;
    if (step.is_error === true) result.is_error = true;
    appendTo('user', result);
  }

  return { messages, unmapped };
}

/** Concatenates the `text` of a `Content[]`, which is how summaries are carried. */
function joinText(contents: unknown): string {
  if (!Array.isArray(contents)) return '';
  return contents
    .map((item) =>
      typeof item === 'object' && item !== null
        ? String((item as Record<string, unknown>).text ?? '')
        : '',
    )
    .join('');
}

/** One `Content` — text, image, audio or document — into an IR content part. */
function decodeContent(entry: unknown): InputContentPart | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const content = entry as Record<string, unknown>;

  if (content.type === 'text') {
    return typeof content.text === 'string'
      ? { type: 'input_text', text: content.text }
      : null;
  }

  if (
    content.type === 'image' ||
    content.type === 'audio' ||
    content.type === 'document' ||
    content.type === 'video'
  ) {
    const file: InputContentPart = { type: 'input_file' };
    // `uri` and `data` are alternatives; the IR keeps the same distinction as
    // `file_id` vs `file_data`.
    if (typeof content.uri === 'string') file.file_id = content.uri;
    else if (typeof content.data === 'string') file.file_data = content.data;
    if (typeof content.mime_type === 'string') file.mime_type = content.mime_type;
    return file;
  }

  return null;
}

function applyGenerationConfig(request: HelixRequest, config: unknown): void {
  if (typeof config !== 'object' || config === null) return;
  const c = config as Record<string, unknown>;

  if (typeof c.max_output_tokens === 'number') {
    request.max_output_tokens = c.max_output_tokens;
  }
  if (typeof c.seed === 'number') request.seed = c.seed;
  if (Array.isArray(c.stop_sequences)) {
    request.stop = c.stop_sequences.filter((s): s is string => typeof s === 'string');
  }

  // No temperature, top_p, top_k, candidate_count or penalties exist on this
  // surface, so there is nothing to read for them.

  const reasoning: NonNullable<HelixRequest['reasoning']> = {};
  if (
    c.thinking_level === 'minimal' ||
    c.thinking_level === 'low' ||
    c.thinking_level === 'medium' ||
    c.thinking_level === 'high'
  ) {
    reasoning.effort = c.thinking_level;
  }
  if (c.thinking_summaries === 'auto' || c.thinking_summaries === 'none') {
    reasoning.summary = c.thinking_summaries;
  }
  if (Object.keys(reasoning).length > 0) request.reasoning = reasoning;

  const choice = decodeToolChoice(c.tool_choice);
  if (choice !== undefined) request.tool_choice = choice;
}

function decodeToolChoice(choice: unknown): HelixToolChoice | undefined {
  if (typeof choice === 'string') {
    if (choice === 'auto') return 'auto';
    if (choice === 'none') return 'none';
    // `any` and `validated` both mean "you must call something"; the IR has one
    // arm for that, and `validated`'s extra checking is not expressible.
    if (choice === 'any' || choice === 'validated') return 'required';
    return undefined;
  }

  if (typeof choice !== 'object' || choice === null) return undefined;
  const allowed = (choice as Record<string, unknown>).allowed_tools;
  if (typeof allowed !== 'object' || allowed === null) return undefined;

  const a = allowed as Record<string, unknown>;
  const names = Array.isArray(a.tools)
    ? a.tools.filter((n): n is string => typeof n === 'string')
    : [];

  if (names.length === 1 && names[0] !== undefined) {
    return { type: 'function', name: names[0] };
  }
  if (a.mode === 'none') return 'none';
  if (a.mode === 'auto') return 'auto';
  return names.length > 0 ? 'required' : undefined;
}

/**
 * Flat and discriminated by `type`, unlike `generateContent`'s
 * `{ functionDeclarations: [...] }` grouping — so no ungrouping is needed, just a
 * filter. The native tools are separated rather than dropped.
 */
function decodeTools(tools: unknown): {
  tools: HelixTool[] | undefined;
  native: unknown[];
} {
  if (!Array.isArray(tools)) return { tools: undefined, native: [] };

  const out: HelixTool[] = [];
  const native: unknown[] = [];

  for (const entry of tools) {
    if (typeof entry !== 'object' || entry === null) continue;
    const t = entry as Record<string, unknown>;

    if (t.type !== 'function') {
      native.push(entry);
      continue;
    }
    if (typeof t.name !== 'string') continue;

    const tool: HelixTool = { type: 'function', name: t.name };
    if (typeof t.description === 'string') tool.description = t.description;
    if (typeof t.parameters === 'object' && t.parameters !== null) {
      tool.parameters = t.parameters as object;
    }
    out.push(tool);
  }

  return { tools: out.length > 0 ? out : undefined, native };
}

/**
 * `response_format` is a union, and may be an array of them for multimodal
 * output. Only the `text` arm has an IR representation.
 *
 * **The mime type is what selects JSON**, with or without a schema, so it has to
 * be read: a `schema` is scoped to `application/json` and a bare
 * `mime_type: 'application/json'` is the schema-less JSON mode.
 *
 * **Known defect, see `por-arreglar.md`:** the `audio`/`image`/`video` arms and
 * the trailing entries of an array are dropped silently. `response_format` is in
 * `KNOWN_FIELDS`, so they do not reach `passthrough` either.
 */
function decodeResponseFormat(format: unknown): HelixResponseFormat | undefined {
  const first = Array.isArray(format) ? format[0] : format;
  if (typeof first !== 'object' || first === null) return undefined;

  const f = first as Record<string, unknown>;
  if (typeof f.schema === 'object' && f.schema !== null) {
    return {
      type: 'json_schema',
      // Asymmetry 9 again: Gemini schemas are unnamed, so a placeholder keeps the
      // IR valid.
      name: 'response',
      schema: f.schema as object,
    };
  }
  if (f.mime_type === 'application/json') return { type: 'json_object' };
  if (f.type === 'text') return { type: 'text' };
  return undefined;
}

const KNOWN_FIELDS = new Set([
  'model',
  'input',
  'stream',
  'store',
  'background',
  'previous_interaction_id',
  'system_instruction',
  'tools',
  'generation_config',
  'response_format',
]);

function collectPassthrough(
  body: Record<string, unknown>,
  unmapped: { index: number; step: unknown }[],
  native: unknown[],
): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {};
  let found = false;

  for (const [key, value] of Object.entries(body)) {
    if (KNOWN_FIELDS.has(key)) continue;
    extra[key] = value;
    found = true;
  }

  if (unmapped.length > 0) {
    extra[UNMAPPED_STEPS_KEY] = unmapped;
    found = true;
  }
  if (native.length > 0) {
    extra[NATIVE_TOOLS_KEY] = native;
    found = true;
  }

  return found ? extra : undefined;
}

/* ────────────────────────────── encode ────────────────────────────── */

export interface EncodedInteractionsBody {
  body: Record<string, unknown>;
  warnings: HelixWarning[];
}

export function encodeInteractionsBody(
  request: HelixRequest,
  stream: boolean,
  opts?: EncodeOptions,
): EncodedInteractionsBody {
  const { warn, warnings } = createWarner(opts);

  const body: Record<string, unknown> = {
    // Back in the body here, unlike `generateContent` where it is a URI segment.
    model: request.model,
    input: encodeInput(request, warn),
  };

  // Only sent when true: `stream: false` is the default, and emitting it would
  // make every non-streaming body differ from the one a client sent.
  if (stream) body.stream = true;

  if (request.instructions !== undefined) {
    body.system_instruction = request.instructions;
  }
  if (request.store !== undefined) body.store = request.store;
  if (request.background !== undefined) body.background = request.background;
  if (request.previous_response_id !== undefined) {
    body.previous_interaction_id = request.previous_response_id;
  }

  const tools = encodeTools(request, warn);
  if (tools.length > 0) body.tools = tools;

  const config = encodeGenerationConfig(request, warn);
  if (Object.keys(config).length > 0) body.generation_config = config;

  const format = encodeResponseFormat(request.text?.format, warn);
  if (format) body.response_format = format;

  warnUnsupported(request, warn);

  if (request.passthrough) {
    for (const [key, value] of Object.entries(request.passthrough)) {
      // Ours, already consumed above — forwarding them would put private keys on
      // the wire.
      if (key === UNMAPPED_STEPS_KEY || key === NATIVE_TOOLS_KEY) continue;
      if (key in body) continue;
      body[key] = value;
    }
  }

  return { body, warnings };
}

/**
 * The flattening half: role-tagged messages into a flat `Step[]`.
 *
 * One message can produce several steps — a `model_output` for its text followed
 * by a `function_call` per tool call — which is why this cannot be a `map`.
 */
function encodeInput(request: HelixRequest, warn: Warn): unknown[] {
  const steps: Record<string, unknown>[] = [];

  for (const [index, message] of request.input.entries()) {
    const contents: Record<string, unknown>[] = [];
    const trailing: Record<string, unknown>[] = [];

    for (const part of message.content) {
      if (part.type === 'input_text') {
        contents.push({ type: 'text', text: part.text });
        continue;
      }

      if (part.type === 'input_file') {
        const content = encodeFilePart(part, index, warn);
        if (content) contents.push(content);
        continue;
      }

      if (part.type === 'reasoning') {
        // **Ordering matters.** The thought has to precede the call it explains,
        // which is why it joins `trailing` rather than being emitted separately —
        // and why replaying a call without it fails.
        trailing.push({
          type: 'thought',
          ...(part.text !== undefined && {
            summary: [{ type: 'text', text: part.text }],
          }),
          ...(part.signature !== undefined && { signature: part.signature }),
        });
        continue;
      }

      if (part.type === 'tool_call') {
        // **`part.signature` is deliberately not sent.** `FunctionCallStep` has no
        // such field on this surface — the signature belongs to the `thought` step
        // handled above, and `InputToolCall.signature` exists for
        // `generateContent`, where it is a sibling of `functionCall` instead.
        // Adding it here "for symmetry" would put an unknown key on the wire.
        trailing.push({
          type: 'function_call',
          id: part.id,
          name: part.name,
          arguments: normaliseArgs(part),
        });
        continue;
      }

      // tool_result — a step of its own, and unlike `generateContent` it
      // correlates by id, so a missing name is not fatal here.
      trailing.push({
        type: 'function_result',
        call_id: part.tool_call_id,
        ...(part.name !== undefined && { name: part.name }),
        result: part.content ?? null,
        ...(part.is_error === true && { is_error: true }),
      });
    }

    if (contents.length > 0) {
      steps.push({
        type: message.role === 'assistant' ? 'model_output' : 'user_input',
        content: contents,
      });
    }
    steps.push(...trailing);
  }

  return reinsertUnmapped(steps, request.passthrough);
}

/**
 * Puts the parked steps back where they were.
 *
 * Best effort by design: the indices are exact for a same-surface round trip,
 * which is the case that matters, and clamp to the end when the message list has
 * been rebuilt into a different length. Appending in order is still better than
 * dropping — a `thought` step carries the signature the backend validates.
 */
function reinsertUnmapped(
  steps: Record<string, unknown>[],
  passthrough: Record<string, unknown> | undefined,
): unknown[] {
  const parked = passthrough?.[UNMAPPED_STEPS_KEY];
  if (!Array.isArray(parked) || parked.length === 0) return steps;

  const out: unknown[] = [...steps];
  for (const entry of parked) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { index, step } = entry as { index?: unknown; step?: unknown };
    if (step === undefined) continue;
    const at = typeof index === 'number' ? Math.min(index, out.length) : out.length;
    out.splice(at, 0, step);
  }
  return out;
}

function encodeFilePart(
  part: Extract<InputContentPart, { type: 'input_file' }>,
  index: number,
  warn: Warn,
): Record<string, unknown> | null {
  // The IR does not record which kind of media a file is, and this surface
  // demands it as the discriminator. The mime type is the only evidence.
  const mime = part.mime_type;
  if (mime === undefined) {
    warn(
      'unsupported_content',
      'Interactions content blocks are typed by media kind, which needs a mime_type; the part was dropped.',
      `input[${index}]`,
    );
    return null;
  }

  const kind = mime.startsWith('image/')
    ? 'image'
    : mime.startsWith('audio/')
      ? 'audio'
      : mime.startsWith('video/')
        ? 'video'
        : 'document';

  const content: Record<string, unknown> = { type: kind, mime_type: mime };
  if (part.file_id !== undefined) content.uri = part.file_id;
  else if (part.file_data !== undefined) content.data = String(part.file_data);
  else return null;

  return content;
}

function normaliseArgs(part: InputToolCall): unknown {
  if (part.arguments !== undefined && part.arguments !== null) {
    return part.arguments;
  }
  return part.raw_arguments !== undefined
    ? parseMaybeJson(part.raw_arguments)
    : {};
}

function encodeTools(request: HelixRequest, warn: Warn): unknown[] {
  const tools: unknown[] = [];

  for (const tool of request.tools ?? []) {
    const declaration: Record<string, unknown> = {
      type: 'function',
      name: tool.name,
    };
    if (tool.description !== undefined) declaration.description = tool.description;
    if (tool.parameters !== undefined) {
      declaration.parameters = sanitiseSchema(tool.parameters, warn);
    }
    if (tool.strict !== undefined) {
      warn(
        'unsupported_param',
        `Interactions has no strict flag for function declarations; it was dropped for '${tool.name}'.`,
        'tools[].strict',
      );
    }
    tools.push(declaration);
  }

  // Native tools come back only when they left this same surface. Sending them to
  // a different provider is meaningless, which is what the passthrough policy in
  // `encodeRequest` already governs.
  const native = request.passthrough?.[NATIVE_TOOLS_KEY];
  if (Array.isArray(native)) tools.push(...native);

  return tools;
}

function encodeGenerationConfig(
  request: HelixRequest,
  warn: Warn,
): Record<string, unknown> {
  const config: Record<string, unknown> = {};

  if (request.max_output_tokens !== undefined) {
    config.max_output_tokens = request.max_output_tokens;
  }
  if (request.seed !== undefined) config.seed = request.seed;
  if (request.stop !== undefined) config.stop_sequences = request.stop;

  if (request.reasoning?.effort !== undefined) {
    const effort = request.reasoning.effort;
    if (effort === 'xhigh' || effort === 'max') {
      // `thinking_level` tops out at `high`; Anthropic's two levels above it clamp.
      warn(
        'lossy_conversion',
        `Gemini has no '${effort}' thinking level; it was lowered to 'high'.`,
        'reasoning.effort',
      );
      config.thinking_level = 'high';
    } else {
      // A direct match, unlike `generateContent`, which only speaks token budgets.
      config.thinking_level = effort;
    }
  }
  if (request.reasoning?.summary !== undefined) {
    config.thinking_summaries = request.reasoning.summary;
  }
  if (request.reasoning?.max_tokens !== undefined) {
    warn(
      'lossy_conversion',
      'Interactions expresses reasoning as a level, not a token budget; reasoning.max_tokens was dropped.',
      'reasoning.max_tokens',
    );
  }

  const choice = encodeToolChoice(request.tool_choice);
  if (choice !== undefined) config.tool_choice = choice;

  return config;
}

function encodeToolChoice(choice: HelixToolChoice | undefined): unknown {
  if (choice === undefined) return undefined;
  if (choice === 'auto') return 'auto';
  if (choice === 'none') return 'none';
  if (choice === 'required') return 'any';
  return { allowed_tools: { mode: 'any', tools: [choice.name] } };
}

/**
 * **There is no `json` arm.** `ResponseFormat` is a `oneOf` over `text`, `audio`,
 * `image` and `video`, each discriminated by a `const` type, and structured
 * output is asked for through the *text* one. What selects JSON is `mime_type`,
 * not `type` — a `schema` without it is inert, since the spec scopes it to
 * "Only applicable when mime_type is application/json".
 */
function encodeResponseFormat(
  format: HelixResponseFormat | undefined,
  warn: Warn,
): unknown {
  if (format === undefined) return undefined;

  if (format.type === 'json_schema') {
    const encoded: Record<string, unknown> = {
      type: 'text',
      mime_type: 'application/json',
      schema: sanitiseSchema(format.schema, warn),
    };
    // Asymmetry 9, same as `gemini.generate`: Gemini schemas are unnamed.
    warn(
      'lossy_conversion',
      `Gemini response schemas are unnamed; the schema name '${format.name}' was dropped.`,
      'text.format.name',
    );
    if (format.strict !== undefined) {
      warn(
        'unsupported_param',
        'Interactions has no strict schema flag; text.format.strict was dropped.',
        'text.format.strict',
      );
    }
    return encoded;
  }

  // Schema-less JSON *is* expressible: the mime type carries the mode, and only
  // `type` is required, so leaving `schema` out is the whole of it.
  if (format.type === 'json_object') {
    return { type: 'text', mime_type: 'application/json' };
  }

  // No `mime_type` on purpose. `text/plain` is the default, and stating it would
  // invent an intent the IR never held — this way `{type:'text'}` round trips
  // byte for byte.
  return { type: 'text' };
}

/**
 * The parameters this surface removed.
 *
 * All six sampling controls exist on `generateContent` and on every other
 * provider, so a request reaching here with them set is ordinary, not exotic —
 * which is exactly why silence would be the wrong answer.
 */
function warnUnsupported(request: HelixRequest, warn: Warn): void {
  const dropped: [unknown, string][] = [
    [request.temperature, 'temperature'],
    [request.top_p, 'top_p'],
    [request.top_k, 'top_k'],
    [request.n, 'n'],
    [request.presence_penalty, 'presence_penalty'],
    [request.frequency_penalty, 'frequency_penalty'],
  ];

  for (const [value, param] of dropped) {
    if (value === undefined) continue;
    warn(
      'unsupported_param',
      `The Interactions API exposes no sampling controls; ${param} was dropped.`,
      param,
    );
  }

  if (request.parallel_tool_calls !== undefined) {
    warn(
      'unsupported_param',
      'Gemini does not expose parallel tool call control; parallel_tool_calls was dropped.',
      'parallel_tool_calls',
    );
  }
  if (request.user !== undefined) {
    warn(
      'unsupported_param',
      'Interactions has no end-user identifier field; user was dropped. Consider labels.',
      'user',
    );
  }
}
