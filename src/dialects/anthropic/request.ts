/**
 * `POST /v1/messages` ⇄ IR, both directions.
 *
 * Decode and encode live together because they are one mapping: a field added
 * to one side quietly stops round-tripping on the other.
 *
 * Where this wire differs from the other two, and how each is resolved:
 *
 * - **`max_tokens` is required.** The IR's `max_output_tokens` is not, so the
 *   encoder supplies `DEFAULT_MAX_TOKENS` with a `lossy_conversion` warning.
 * - **`system` is a top-level field**, like Gemini's `systemInstruction`; a
 *   `system` message *inside* `messages` is a different, newer feature that only
 *   some models accept. A same-dialect round trip keeps it in place; a foreign
 *   request folds it into the top-level prompt and warns.
 * - **Tool results live in a `user` turn** with an explicit `is_error`, which is
 *   the shape the IR already uses — nothing to split here, unlike OpenAI.
 * - **Thinking blocks carry a `signature`** that must be replayed byte-exact. A
 *   `thinking` block becomes `InputReasoning { text, signature }`; a
 *   `redacted_thinking` block has no text at all, so it becomes `{ signature }`
 *   with `text` absent, and the absence is what encodes it back as redacted.
 * - **Tool arguments are objects** (`input`), like Gemini and unlike OpenAI, so
 *   there is no `raw_arguments` to preserve.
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
  InputFile,
  InputMessage,
  InputReasoning,
  InputToolCall,
  InputToolResult,
} from '../../core/index.js';
import type { MessagesRequestBody } from './wire.types.js';
import {
  DEFAULT_MAX_TOKENS,
  PROVIDER,
  createWarner,
  findToolCallName,
  parseMaybeJson,
  record,
  requireModel,
  requireObjectBody,
  str,
} from './shared.js';
import type { Warn } from './shared.js';

/* ────────────────────────────── decode ────────────────────────────── */

export interface DecodedMessagesBody {
  request: HelixRequest;
  stream: boolean;
}

export function decodeMessagesBody(body: unknown): DecodedMessagesBody {
  const raw = requireObjectBody(body);
  const model = requireModel(raw);
  const b = raw as MessagesRequestBody & Record<string, unknown>;

  if (!Array.isArray(b.messages)) {
    throw new HelixError({
      category: 'invalid_request',
      message: "Missing required parameter: 'messages'.",
      provider: PROVIDER,
    });
  }

  const request: HelixRequest = { model, input: decodeMessages(b.messages) };

  const instructions = decodeSystem(b.system);
  if (instructions !== undefined) request.instructions = instructions;

  if (typeof b.max_tokens === 'number') request.max_output_tokens = b.max_tokens;
  if (typeof b.temperature === 'number') request.temperature = b.temperature;
  if (typeof b.top_p === 'number') request.top_p = b.top_p;
  if (typeof b.top_k === 'number') request.top_k = b.top_k;

  if (Array.isArray(b.stop_sequences)) {
    request.stop = b.stop_sequences.filter(
      (s): s is string => typeof s === 'string',
    );
  }

  const userId = record(b.metadata)?.user_id;
  if (typeof userId === 'string') request.user = userId;

  const tools = decodeTools(b.tools);
  if (tools) request.tools = tools;

  const choice = decodeToolChoice(b.tool_choice);
  if (choice.tool_choice !== undefined) request.tool_choice = choice.tool_choice;
  if (choice.parallel_tool_calls !== undefined) {
    request.parallel_tool_calls = choice.parallel_tool_calls;
  }

  const reasoning = decodeReasoning(b.thinking, b.output_config);
  if (reasoning) request.reasoning = reasoning;

  const format = decodeOutputFormat(b.output_config);
  if (format) request.text = { format };

  const passthrough = collectPassthrough(b, reasoning !== undefined);
  if (passthrough) request.passthrough = passthrough;

  return { request, stream: b.stream === true };
}

/**
 * `system` is a bare string or an array of text blocks. The blocks' own
 * `cache_control` is not representable in the IR and is dropped here; the IR
 * carries one string.
 */
function decodeSystem(system: unknown): string | undefined {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return undefined;

  const text = system
    .map((block) => str(record(block)?.text))
    .filter((t) => t !== '')
    .join('\n\n');
  return text === '' ? undefined : text;
}

function decodeMessages(messages: unknown[]): InputMessage[] {
  const input: InputMessage[] = [];

  for (const entry of messages) {
    const m = record(entry);
    if (!m) continue;

    const role =
      m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
    const content = decodeContent(m.content, input);
    if (content.length > 0) input.push({ role, content });
  }

  return input;
}

/**
 * `previous` is read, not written: a `tool_result` carries only an id, and the
 * function name Gemini correlates on (**asymmetry 1**) has to be recovered from
 * the `tool_use` that requested it.
 */
function decodeContent(content: unknown, previous: InputMessage[]): InputContentPart[] {
  if (typeof content === 'string') {
    return content === '' ? [] : [{ type: 'input_text', text: content }];
  }
  if (!Array.isArray(content)) return [];

  const parts: InputContentPart[] = [];
  for (const entry of content) {
    const block = record(entry);
    if (!block) continue;

    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string') {
          parts.push({ type: 'input_text', text: block.text });
        }
        break;

      case 'image':
      case 'document': {
        const file = decodeFileBlock(block);
        if (file) parts.push(file);
        break;
      }

      case 'tool_use': {
        if (typeof block.id !== 'string' || typeof block.name !== 'string') break;
        const call: InputToolCall = {
          type: 'tool_call',
          id: block.id,
          name: block.name,
          // An object on this wire, so there is no original string to keep.
          arguments: block.input ?? {},
        };
        parts.push(call);
        break;
      }

      case 'tool_result': {
        if (typeof block.tool_use_id !== 'string') break;
        const result: InputToolResult = {
          type: 'tool_result',
          tool_call_id: block.tool_use_id,
          content: decodeToolResultContent(block.content),
        };
        const name = findToolCallName(previous, block.tool_use_id);
        if (name !== undefined) result.name = name;
        if (block.is_error === true) result.is_error = true;
        parts.push(result);
        break;
      }

      case 'thinking': {
        const reasoning: InputReasoning = {
          type: 'reasoning',
          text: str(block.thinking),
        };
        if (typeof block.signature === 'string') {
          reasoning.signature = block.signature;
        }
        parts.push(reasoning);
        break;
      }

      case 'redacted_thinking': {
        // No text at all — the absence is deliberate and is what the encoder
        // reads to write a `redacted_thinking` block back.
        const reasoning: InputReasoning = { type: 'reasoning' };
        if (typeof block.data === 'string') reasoning.signature = block.data;
        parts.push(reasoning);
        break;
      }

      default:
        // Server tool blocks (`server_tool_use`, `web_search_tool_result`, …)
        // and `container_upload` have no IR arm. Known gap 2 in `index.ts`.
        break;
    }
  }
  return parts;
}

/**
 * `image` and `document` blocks share a `source` union: `base64`, `url`, `file`
 * and (documents only) `text`. The IR has one `input_file` part for all of them.
 */
function decodeFileBlock(block: Record<string, unknown>): InputFile | null {
  const source = record(block.source);
  if (!source) return null;

  const file: InputFile = { type: 'input_file' };
  if (typeof block.title === 'string') file.filename = block.title;

  switch (source.type) {
    case 'file':
      if (typeof source.file_id !== 'string') return null;
      file.file_id = source.file_id;
      return file;
    case 'url':
      if (typeof source.url !== 'string') return null;
      file.file_data = source.url;
      return file;
    case 'base64':
      if (typeof source.data !== 'string') return null;
      file.file_data = source.data;
      if (typeof source.media_type === 'string') file.mime_type = source.media_type;
      return file;
    case 'text':
      if (typeof source.data !== 'string') return null;
      file.file_data = source.data;
      file.mime_type = typeof source.media_type === 'string' ? source.media_type : 'text/plain';
      return file;
    default:
      return null;
  }
}

/**
 * A result is a string, or an array of `text` / `image` / `document` blocks. All
 * text collapses to one string, parsed as JSON when it is some — the form the
 * other dialects produce. Anything with a non-text block is kept verbatim: there
 * is no lossless flattening of an image.
 */
function decodeToolResultContent(content: unknown): unknown {
  if (typeof content === 'string') return parseMaybeJson(content);
  if (!Array.isArray(content)) return content ?? '';

  const blocks = content.map(record);
  if (blocks.every((b) => b?.type === 'text')) {
    return parseMaybeJson(blocks.map((b) => str(b?.text)).join(''));
  }
  return content;
}

/**
 * Only client tools — `name` + `input_schema`, with no `type` or `type:
 * "custom"` — have an IR arm. Server tools (`web_search_20260209`, …) and
 * Anthropic-defined tools (`bash_20250124`, …) are dropped; see known gap 1.
 */
function decodeTools(tools: unknown): HelixTool[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;

  const out: HelixTool[] = [];
  for (const entry of tools) {
    const tool = record(entry);
    if (!tool || typeof tool.name !== 'string') continue;
    if (tool.type !== undefined && tool.type !== 'custom') continue;

    const helixTool: HelixTool = { type: 'function', name: tool.name };
    if (typeof tool.description === 'string') helixTool.description = tool.description;
    const schema = record(tool.input_schema);
    if (schema) helixTool.parameters = schema;
    if (typeof tool.strict === 'boolean') helixTool.strict = tool.strict;
    out.push(helixTool);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * `disable_parallel_tool_use` rides on `tool_choice` here, while the IR keeps it
 * as its own flag — so one field decodes into two.
 */
function decodeToolChoice(choice: unknown): {
  tool_choice?: HelixToolChoice;
  parallel_tool_calls?: boolean;
} {
  const c = record(choice);
  if (!c) return {};

  const out: { tool_choice?: HelixToolChoice; parallel_tool_calls?: boolean } = {};
  switch (c.type) {
    case 'auto':
      out.tool_choice = 'auto';
      break;
    case 'none':
      out.tool_choice = 'none';
      break;
    case 'any':
      out.tool_choice = 'required';
      break;
    case 'tool':
      if (typeof c.name === 'string') {
        out.tool_choice = { type: 'function', name: c.name };
      }
      break;
    default:
      break;
  }
  if (c.disable_parallel_tool_use === true) out.parallel_tool_calls = false;
  return out;
}

/**
 * Two wire fields feed `reasoning`: `thinking` (a budget and a display mode) and
 * `output_config.effort`.
 *
 * Only the `enabled` form of `thinking` is read — it is the one with a value the
 * IR can carry. `adaptive`, `disabled` and `between_tools` say nothing the IR
 * can express, so they stay in `passthrough` verbatim and come back out on a
 * same-dialect round trip.
 */
function decodeReasoning(
  thinking: unknown,
  outputConfig: unknown,
): HelixRequest['reasoning'] {
  const reasoning: NonNullable<HelixRequest['reasoning']> = {};

  const t = record(thinking);
  if (t?.type === 'enabled' && typeof t.budget_tokens === 'number') {
    reasoning.max_tokens = t.budget_tokens;
  }
  if (t && (t.type === 'enabled' || t.type === 'adaptive')) {
    if (t.display === 'summarized') reasoning.summary = 'auto';
    else if (t.display === 'omitted') reasoning.summary = 'none';
  }

  const effort = record(outputConfig)?.effort;
  if (
    effort === 'low' ||
    effort === 'medium' ||
    effort === 'high' ||
    effort === 'xhigh' ||
    effort === 'max'
  ) {
    reasoning.effort = effort;
  }

  return Object.keys(reasoning).length > 0 ? reasoning : undefined;
}

/**
 * `output_config.format` is `{ type: "json_schema", schema }` with no name; the
 * IR requires one, so the schema's own `title` serves, else a fixed placeholder.
 */
function decodeOutputFormat(outputConfig: unknown): HelixResponseFormat | undefined {
  const format = record(record(outputConfig)?.format);
  if (format?.type !== 'json_schema') return undefined;
  const schema = record(format.schema);
  if (!schema) return undefined;

  return {
    type: 'json_schema',
    name: typeof schema.title === 'string' ? schema.title : 'response',
    schema,
  };
}

/** Fields this dialect maps explicitly. Anything else is passthrough. */
const KNOWN_FIELDS = new Set([
  'model',
  'messages',
  'system',
  'max_tokens',
  'stream',
  'temperature',
  'top_p',
  'top_k',
  'stop_sequences',
  'metadata',
  'tools',
  'tool_choice',
  'output_config',
]);

/**
 * Everything unrecognised, kept verbatim: `cache_control`, `service_tier`,
 * `container`, `speed`, `inference_geo`, `context_management`, and whatever
 * Anthropic ships next.
 *
 * `thinking` is the one field handled by value rather than by name: its
 * `enabled` form was read into `reasoning`, every other form is a setting the IR
 * cannot say and must not lose.
 */
function collectPassthrough(
  body: Record<string, unknown>,
  thinkingWasRead: boolean,
): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {};
  let found = false;

  for (const [key, value] of Object.entries(body)) {
    if (KNOWN_FIELDS.has(key)) continue;
    if (key === 'thinking' && thinkingWasRead) continue;
    extra[key] = value;
    found = true;
  }

  // `output_config` is partially mapped: `effort` and `format` have IR homes,
  // `task_budget` and the rest do not. Keep the remainder so it still travels.
  const outputConfig = record(body.output_config);
  if (outputConfig) {
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(outputConfig)) {
      if (key === 'effort' || key === 'format') continue;
      rest[key] = value;
    }
    if (Object.keys(rest).length > 0) {
      extra.output_config = rest;
      found = true;
    }
  }

  return found ? extra : undefined;
}

/* ────────────────────────────── encode ────────────────────────────── */

export interface EncodedMessagesBody {
  body: Record<string, unknown>;
  warnings: HelixWarning[];
}

/**
 * `sameDialect` says whether the request was decoded from this wire. It governs
 * the one place where fidelity and portability pull apart: a `system` message
 * mid-conversation is kept in place for a same-dialect round trip and folded
 * into the top-level prompt — the form every model accepts — otherwise.
 */
export function encodeMessagesBody(
  request: HelixRequest,
  stream: boolean,
  sameDialect: boolean,
  opts?: EncodeOptions,
): EncodedMessagesBody {
  const { warn, warnings } = createWarner(opts);

  const body: Record<string, unknown> = { model: request.model };

  if (request.max_output_tokens !== undefined) {
    body.max_tokens = request.max_output_tokens;
  } else {
    warn(
      'lossy_conversion',
      `Anthropic requires max_tokens and none was given; ${DEFAULT_MAX_TOKENS} was used.`,
      'max_output_tokens',
    );
    body.max_tokens = DEFAULT_MAX_TOKENS;
  }

  const { system, messages } = encodeMessages(request, sameDialect, warn);
  body.messages = messages;
  if (system !== undefined) body.system = system;

  if (stream) body.stream = true;

  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.top_p !== undefined) body.top_p = request.top_p;
  if (request.top_k !== undefined) body.top_k = request.top_k;
  if (request.stop !== undefined && request.stop.length > 0) {
    body.stop_sequences = request.stop;
  }
  if (request.user !== undefined) body.metadata = { user_id: request.user };

  if (request.tools !== undefined && request.tools.length > 0) {
    body.tools = request.tools.map(encodeTool);
  }

  const toolChoice = encodeToolChoice(request);
  if (toolChoice) body.tool_choice = toolChoice;

  const thinking = encodeThinking(request);
  if (thinking) body.thinking = thinking;

  const outputConfig = encodeOutputConfig(request, warn);
  if (outputConfig) body.output_config = outputConfig;

  // Parameters with no home on this wire.
  if (request.n !== undefined) {
    warn('unsupported_param', 'Anthropic generates one completion per request; n was dropped.', 'n');
  }
  if (request.seed !== undefined) {
    warn('unsupported_param', 'Anthropic has no seed parameter; it was dropped.', 'seed');
  }
  if (request.presence_penalty !== undefined) {
    warn('unsupported_param', 'Anthropic has no presence_penalty; it was dropped.', 'presence_penalty');
  }
  if (request.frequency_penalty !== undefined) {
    warn('unsupported_param', 'Anthropic has no frequency_penalty; it was dropped.', 'frequency_penalty');
  }
  for (const key of ['store', 'background', 'previous_response_id'] as const) {
    if (request[key] !== undefined) {
      warn(
        'unsupported_param',
        `The Messages API does not store responses; ${key} was dropped.`,
        key,
      );
    }
  }

  if (request.passthrough) {
    for (const [key, value] of Object.entries(request.passthrough)) {
      if (key === 'output_config') {
        // Partially mapped on the way in, so merged rather than skipped: the
        // unmapped sub-fields rejoin the mapped ones.
        const existing = record(body.output_config) ?? {};
        const extra = record(value) ?? {};
        body.output_config = { ...extra, ...existing };
        continue;
      }
      // Never let passthrough overwrite a field we mapped deliberately.
      if (key in body) continue;
      body[key] = value;
    }
  }

  return { body, warnings };
}

function encodeMessages(
  request: HelixRequest,
  sameDialect: boolean,
  warn: Warn,
): { system: string | undefined; messages: Record<string, unknown>[] } {
  const systemParts: string[] = [];
  if (request.instructions !== undefined) systemParts.push(request.instructions);

  const messages: Record<string, unknown>[] = [];

  for (const [index, message] of request.input.entries()) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOf(message.content);
      if (sameDialect) {
        // Exact: it came in as a `system` turn and leaves as one.
        messages.push({ role: 'system', content: text });
      } else {
        warn(
          'lossy_conversion',
          `A mid-conversation ${message.role} message was folded into the system prompt; its position was lost.`,
          `input[${index}]`,
        );
        systemParts.push(text);
      }
      continue;
    }

    const content = encodeContent(message.content, index, warn);
    // Anthropic rejects an empty content array, so a turn with nothing
    // encodable in it is dropped rather than sent.
    if (content.length === 0) continue;

    // A single text block goes out as the bare string the wire also accepts —
    // the form hand-written requests use, which keeps a round trip byte-exact.
    const only = content[0];
    const bare =
      content.length === 1 && only?.type === 'text' && typeof only.text === 'string'
        ? only.text
        : content;
    messages.push({ role: message.role, content: bare });
  }

  return {
    system: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    messages,
  };
}

function textOf(parts: InputContentPart[]): string {
  return parts
    .filter((p): p is Extract<InputContentPart, { type: 'input_text' }> =>
      p.type === 'input_text',
    )
    .map((p) => p.text)
    .join('');
}

function encodeContent(
  parts: InputContentPart[],
  messageIndex: number,
  warn: Warn,
): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];

  for (const [partIndex, part] of parts.entries()) {
    const at = `input[${messageIndex}].content[${partIndex}]`;

    switch (part.type) {
      case 'input_text':
        if (part.text !== '') blocks.push({ type: 'text', text: part.text });
        break;

      case 'input_file': {
        const block = encodeFileBlock(part, at, warn);
        if (block) blocks.push(block);
        break;
      }

      case 'tool_call':
        blocks.push({
          type: 'tool_use',
          id: part.id,
          name: part.name,
          input: toInputObject(part.arguments, part.raw_arguments, at, warn),
        });
        break;

      case 'tool_result':
        blocks.push({
          type: 'tool_result',
          tool_use_id: part.tool_call_id,
          content: encodeToolResultContent(part.content),
          ...(part.is_error === true && { is_error: true }),
        });
        break;

      case 'reasoning': {
        // A thinking block without its signature is rejected upstream, so
        // sending one would turn a lossy translation into a failed request.
        if (part.signature === undefined) {
          warn(
            'unsupported_content',
            'A reasoning part without a signature cannot be replayed to Anthropic; it was dropped.',
            at,
          );
          break;
        }
        blocks.push(
          part.text === undefined
            ? { type: 'redacted_thinking', data: part.signature }
            : { type: 'thinking', thinking: part.text, signature: part.signature },
        );
        break;
      }
    }
  }

  return blocks;
}

/**
 * Which block an `input_file` becomes depends on what is known about it:
 *
 * - a `file_id` → `document` or `image` by MIME type, defaulting to `document`;
 * - an `http(s)` URL → a `url` source;
 * - a `data:` URL → unpacked into a `base64` source;
 * - raw bytes or a bare base64 string → `base64`, which needs a MIME type and
 *   warns when there is none, since Anthropic will not guess one.
 */
function encodeFileBlock(
  part: InputFile,
  at: string,
  warn: Warn,
): Record<string, unknown> | null {
  const mime = part.mime_type;
  const kind = mime?.startsWith('image/') ? 'image' : 'document';
  const title = part.filename !== undefined ? { title: part.filename } : {};

  if (part.file_id !== undefined) {
    return { type: kind, source: { type: 'file', file_id: part.file_id }, ...title };
  }

  const data = part.file_data;
  if (data === undefined) return null;

  if (typeof data === 'string' && /^https?:\/\//.test(data)) {
    return { type: kind, source: { type: 'url', url: data }, ...title };
  }

  if (typeof data === 'string' && data.startsWith('data:')) {
    const match = /^data:([^;,]+)(?:;base64)?,(.*)$/s.exec(data);
    if (match && match[1] !== undefined && match[2] !== undefined) {
      const mediaType = match[1];
      const blockKind = mediaType.startsWith('image/') ? 'image' : 'document';
      return {
        type: blockKind,
        source: { type: 'base64', media_type: mediaType, data: match[2] },
        ...title,
      };
    }
  }

  if (mime === undefined) {
    warn(
      'unsupported_content',
      'Inline file data needs a mime_type to be sent to Anthropic; the part was dropped.',
      at,
    );
    return null;
  }

  if (mime === 'text/plain' && typeof data === 'string') {
    return { type: 'document', source: { type: 'text', media_type: mime, data }, ...title };
  }

  const base64 = typeof data === 'string' ? data : toBase64(data);
  return { type: kind, source: { type: 'base64', media_type: mime, data: base64 }, ...title };
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * `input` must be a JSON object. The IR's `arguments` is whatever the source
 * sent — an object from Gemini or this wire, a parsed string from OpenAI — so
 * only a non-object has to be coerced, and it warns, because wrapping is a
 * guess about shape.
 */
function toInputObject(
  args: unknown,
  raw: string | undefined,
  at: string,
  warn: Warn,
): Record<string, unknown> {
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

  warn(
    'lossy_conversion',
    'Tool arguments were not a JSON object; Anthropic requires one, so they were wrapped as { value }.',
    at,
  );
  return { value: args };
}

/**
 * A string goes through as text; an array is assumed to be Anthropic content
 * blocks (the shape `decode` keeps when it cannot flatten); anything else is
 * serialised — Anthropic reads tool results as text.
 */
function encodeToolResultContent(content: unknown): unknown {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content;
  return JSON.stringify(content);
}

function encodeTool(tool: HelixTool): Record<string, unknown> {
  return {
    name: tool.name,
    ...(tool.description !== undefined && { description: tool.description }),
    // Required on this wire; an empty object schema is the honest "no arguments".
    input_schema: tool.parameters ?? { type: 'object', properties: {} },
    ...(tool.strict !== undefined && { strict: tool.strict }),
  };
}

/**
 * `tool_choice` and `parallel_tool_calls` fold back into one object. `required`
 * becomes `any`, which some current models reject with a 400 — that is the
 * model's rule, not a translation loss, so it goes out as asked.
 */
function encodeToolChoice(request: HelixRequest): Record<string, unknown> | null {
  const disableParallel = request.parallel_tool_calls === false;
  const choice = request.tool_choice;

  if (choice === undefined && !disableParallel) return null;

  let out: Record<string, unknown>;
  if (choice === undefined || choice === 'auto') out = { type: 'auto' };
  else if (choice === 'none') out = { type: 'none' };
  else if (choice === 'required') out = { type: 'any' };
  else out = { type: 'tool', name: choice.name };

  if (disableParallel && out.type !== 'none') out.disable_parallel_tool_use = true;
  return out;
}

/**
 * A budget becomes `thinking: enabled`; a summary preference alone rides on
 * `adaptive`, which is what every current model runs anyway. Effort does not
 * live here — it is `output_config.effort`.
 */
function encodeThinking(request: HelixRequest): Record<string, unknown> | null {
  const r = request.reasoning;
  if (!r) return null;

  const display =
    r.summary === 'auto' ? 'summarized' : r.summary === 'none' ? 'omitted' : undefined;

  if (r.max_tokens !== undefined) {
    return {
      type: 'enabled',
      budget_tokens: r.max_tokens,
      ...(display !== undefined && { display }),
    };
  }
  if (display !== undefined) return { type: 'adaptive', display };
  return null;
}

function encodeOutputConfig(
  request: HelixRequest,
  warn: Warn,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};

  const effort = request.reasoning?.effort;
  if (effort === 'minimal') {
    warn(
      'lossy_conversion',
      "Anthropic's lowest effort level is 'low'; 'minimal' was raised to it.",
      'reasoning.effort',
    );
    out.effort = 'low';
  } else if (effort !== undefined) {
    out.effort = effort;
  }

  const format = request.text?.format;
  if (format?.type === 'json_schema') {
    out.format = { type: 'json_schema', schema: format.schema };
  } else if (format?.type === 'json_object') {
    warn(
      'unsupported_param',
      'Anthropic has no schema-less JSON mode; text.format json_object was dropped. Use json_schema instead.',
      'text.format',
    );
  }

  return Object.keys(out).length > 0 ? out : null;
}
