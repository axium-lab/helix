/**
 * `POST /v1/responses` ⇄ IR, both directions.
 *
 * The newer surface, and the closer of the two to the IR — which is no
 * coincidence: v0.1 took its vocabulary from here (`input_text`, `output_text`,
 * `instructions`, `max_output_tokens`), so several fields map one to one.
 *
 * Where it differs from `chat/completions` is structure rather than naming: the
 * input is a flat list of *items* instead of messages, so a tool call is a
 * sibling of the message that preceded it rather than a property hanging off it.
 * That flattening is the work in this file.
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
  InputToolResult,
} from '../../core/index.js';
import {
  createWarner,
  findToolCallName,
  flattenText,
  parseMaybeJson,
  requireModel,
  requireObjectBody,
  PROVIDER,
} from './shared.js';

/* ────────────────────────────── decode ────────────────────────────── */

export interface DecodedResponsesBody {
  request: HelixRequest;
  stream: boolean;
}

export function decodeResponsesBody(body: unknown): DecodedResponsesBody {
  const raw = requireObjectBody(body);
  const model = requireModel(raw);

  if (raw.input === undefined) {
    throw new HelixError({
      category: 'invalid_request',
      message: "Missing required parameter: 'input'.",
      provider: PROVIDER,
    });
  }

  const request: HelixRequest = { model, input: decodeInput(raw.input) };

  // A field of its own on this surface, exactly like the IR — no lifting needed.
  if (typeof raw.instructions === 'string') {
    request.instructions = raw.instructions;
  }

  if (typeof raw.max_output_tokens === 'number') {
    request.max_output_tokens = raw.max_output_tokens;
  }
  if (typeof raw.temperature === 'number') request.temperature = raw.temperature;
  if (typeof raw.top_p === 'number') request.top_p = raw.top_p;
  if (typeof raw.user === 'string') request.user = raw.user;
  if (typeof raw.parallel_tool_calls === 'boolean') {
    request.parallel_tool_calls = raw.parallel_tool_calls;
  }

  const tools = decodeTools(raw.tools);
  if (tools) request.tools = tools;

  const toolChoice = decodeToolChoice(raw.tool_choice);
  if (toolChoice !== undefined) request.tool_choice = toolChoice;

  const format = decodeTextFormat(raw.text);
  if (format) request.text = { format };

  const reasoning = decodeReasoning(raw.reasoning);
  if (reasoning) request.reasoning = reasoning;

  const passthrough = collectPassthrough(raw);
  if (passthrough) request.passthrough = passthrough;

  return { request, stream: raw.stream === true };
}

/**
 * Folds a flat item list into messages.
 *
 * `function_call` and `function_call_output` are top-level items here, not parts
 * of a message, so they are attached to the surrounding turn: a call joins the
 * preceding assistant message when there is one, and a result becomes a `user`
 * message the way both other dialects model it.
 */
function decodeInput(input: unknown): InputMessage[] {
  // The shorthand: a bare string is one user message.
  if (typeof input === 'string') {
    return [{ role: 'user', content: [{ type: 'input_text', text: input }] }];
  }
  if (!Array.isArray(input)) return [];

  const messages: InputMessage[] = [];

  for (const entry of input) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;

    if (item.type === 'function_call') {
      const call = decodeFunctionCall(item);
      if (!call) continue;

      // Belongs to the assistant turn it was emitted in.
      const last = messages[messages.length - 1];
      if (last?.role === 'assistant') last.content.push(call);
      else messages.push({ role: 'assistant', content: [call] });
      continue;
    }

    if (item.type === 'function_call_output') {
      const result = decodeFunctionCallOutput(item, messages);
      if (result) messages.push({ role: 'user', content: [result] });
      continue;
    }

    // Everything else is a message, with or without an explicit `type`.
    const role = item.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'developer') {
      continue;
    }
    const content = decodeMessageContent(item.content, role);
    if (content.length > 0) messages.push({ role, content });
  }

  return messages;
}

function decodeMessageContent(
  content: unknown,
  role: string,
): InputContentPart[] {
  if (typeof content === 'string') {
    return [{ type: 'input_text', text: content }];
  }
  if (!Array.isArray(content)) return [];

  const parts: InputContentPart[] = [];
  for (const p of content) {
    if (typeof p !== 'object' || p === null) continue;
    const part = p as Record<string, unknown>;

    // Assistant turns use `output_text`; everything else uses `input_text`.
    if (
      (part.type === 'input_text' || part.type === 'output_text') &&
      typeof part.text === 'string'
    ) {
      parts.push({ type: 'input_text', text: part.text });
      continue;
    }
    if (part.type === 'refusal' && typeof part.refusal === 'string') {
      // A past refusal replayed as context; the IR carries it as plain text
      // because it is history, not a fresh outcome.
      parts.push({ type: 'input_text', text: part.refusal });
      continue;
    }
    if (part.type === 'input_file' || part.type === 'input_image') {
      const out: InputContentPart = { type: 'input_file' };
      if (typeof part.file_id === 'string') out.file_id = part.file_id;
      if (typeof part.filename === 'string') out.filename = part.filename;
      if (typeof part.file_data === 'string') out.file_data = part.file_data;
      else if (typeof part.image_url === 'string') out.file_data = part.image_url;
      parts.push(out);
    }
  }

  if (parts.length === 0 && role === 'assistant') return [];
  return parts;
}

function decodeFunctionCall(item: Record<string, unknown>): InputToolCall | null {
  if (typeof item.name !== 'string') return null;

  // `call_id` is the correlation key; `id` is the item's own identity. The IR
  // keeps `call_id`, since that is what a result refers to.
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

function decodeFunctionCallOutput(
  item: Record<string, unknown>,
  previous: InputMessage[],
): InputToolResult | null {
  if (typeof item.call_id !== 'string') return null;

  const output =
    typeof item.output === 'string' ? item.output : flattenText(item.output);

  const result: InputToolResult = {
    type: 'tool_result',
    tool_call_id: item.call_id,
    content: parseMaybeJson(output),
  };
  const name = findToolCallName(previous, item.call_id);
  if (name !== undefined) result.name = name;
  return result;
}

/** Tools are already flat on this surface — no `function` wrapper to unpick. */
function decodeTools(tools: unknown): HelixTool[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;

  const out: HelixTool[] = [];
  for (const t of tools) {
    if (typeof t !== 'object' || t === null) continue;
    const tool = t as Record<string, unknown>;
    if (tool.type !== 'function' || typeof tool.name !== 'string') continue;

    const entry: HelixTool = { type: 'function', name: tool.name };
    if (typeof tool.description === 'string') entry.description = tool.description;
    if (typeof tool.parameters === 'object' && tool.parameters !== null) {
      entry.parameters = tool.parameters as object;
    }
    if (typeof tool.strict === 'boolean') entry.strict = tool.strict;
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

function decodeToolChoice(choice: unknown): HelixToolChoice | undefined {
  if (choice === 'auto' || choice === 'none' || choice === 'required') {
    return choice;
  }
  if (typeof choice === 'object' && choice !== null) {
    const c = choice as Record<string, unknown>;
    // Flat here, unlike chat's nested `{ function: { name } }`.
    if (c.type === 'function' && typeof c.name === 'string') {
      return { type: 'function', name: c.name };
    }
  }
  return undefined;
}

/** `text.format` — flatter than chat's `response_format.json_schema` wrapper. */
function decodeTextFormat(text: unknown): HelixResponseFormat | undefined {
  if (typeof text !== 'object' || text === null) return undefined;
  const format = (text as Record<string, unknown>).format;
  if (typeof format !== 'object' || format === null) return undefined;

  const f = format as Record<string, unknown>;
  if (f.type === 'text') return { type: 'text' };
  if (f.type === 'json_object') return { type: 'json_object' };
  if (
    f.type === 'json_schema' &&
    typeof f.name === 'string' &&
    typeof f.schema === 'object' &&
    f.schema !== null
  ) {
    const out: HelixResponseFormat = {
      type: 'json_schema',
      name: f.name,
      schema: f.schema as object,
    };
    if (typeof f.strict === 'boolean') out.strict = f.strict;
    return out;
  }
  return undefined;
}

function decodeReasoning(reasoning: unknown): HelixRequest['reasoning'] {
  if (typeof reasoning !== 'object' || reasoning === null) return undefined;
  const r = reasoning as Record<string, unknown>;

  if (r.effort === 'low' || r.effort === 'medium' || r.effort === 'high') {
    return { effort: r.effort };
  }
  return undefined;
}

const KNOWN_FIELDS = new Set([
  'model',
  'input',
  'instructions',
  'stream',
  'temperature',
  'top_p',
  'max_output_tokens',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'text',
  'reasoning',
  'user',
]);

/**
 * Unmapped fields, kept verbatim. This surface has plenty with no cross-provider
 * meaning: `store`, `previous_response_id`, `include`, `truncation`, `metadata`.
 */
function collectPassthrough(
  body: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {};
  let found = false;

  for (const [key, value] of Object.entries(body)) {
    if (KNOWN_FIELDS.has(key)) continue;
    extra[key] = value;
    found = true;
  }
  return found ? extra : undefined;
}

/* ────────────────────────────── encode ────────────────────────────── */

export interface EncodedResponsesBody {
  body: Record<string, unknown>;
  warnings: HelixWarning[];
}

export function encodeResponsesBody(
  request: HelixRequest,
  stream: boolean,
  opts?: EncodeOptions,
): EncodedResponsesBody {
  const { warn, warnings } = createWarner(opts);

  const body: Record<string, unknown> = {
    model: request.model,
    input: encodeInput(request.input),
  };

  if (stream) body.stream = true;
  if (request.instructions !== undefined) {
    body.instructions = request.instructions;
  }
  if (request.max_output_tokens !== undefined) {
    body.max_output_tokens = request.max_output_tokens;
  }
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.top_p !== undefined) body.top_p = request.top_p;
  if (request.user !== undefined) body.user = request.user;
  if (request.parallel_tool_calls !== undefined) {
    body.parallel_tool_calls = request.parallel_tool_calls;
  }

  if (request.tools !== undefined) {
    body.tools = request.tools.map((t) => ({
      type: 'function',
      name: t.name,
      ...(t.description !== undefined && { description: t.description }),
      ...(t.parameters !== undefined && { parameters: t.parameters }),
      ...(t.strict !== undefined && { strict: t.strict }),
    }));
  }

  if (request.tool_choice !== undefined) {
    body.tool_choice =
      typeof request.tool_choice === 'string'
        ? request.tool_choice
        : { type: 'function', name: request.tool_choice.name };
  }

  const format = request.text?.format;
  if (format) {
    body.text = {
      format:
        format.type === 'json_schema'
          ? {
              type: 'json_schema',
              name: format.name,
              schema: format.schema,
              ...(format.strict !== undefined && { strict: format.strict }),
            }
          : { type: format.type },
    };
  }

  if (request.reasoning?.effort !== undefined) {
    const effort = request.reasoning.effort;
    // OpenAI's ladder stops at `high`; the two Anthropic levels above it clamp.
    if (effort === 'xhigh' || effort === 'max') {
      warn(
        'lossy_conversion',
        `OpenAI has no '${effort}' reasoning effort; it was lowered to 'high'.`,
        'reasoning.effort',
      );
      body.reasoning = { effort: 'high' };
    } else {
      body.reasoning = { effort };
    }
  }

  // Unlike chat, this surface *does* support reasoning — but neither surface has
  // top_k, and a reasoning token budget is not expressible as an effort level.
  if (request.top_k !== undefined) {
    warn(
      'unsupported_param',
      'OpenAI has no top_k parameter; it was dropped.',
      'top_k',
    );
  }
  if (request.reasoning?.max_tokens !== undefined) {
    warn(
      'lossy_conversion',
      'OpenAI expresses reasoning as an effort level, not a token budget; reasoning.max_tokens was dropped.',
      'reasoning.max_tokens',
    );
  }
  if (request.stop !== undefined) {
    warn(
      'unsupported_param',
      'The responses surface has no stop sequences; stop was dropped.',
      'stop',
    );
  }
  if (request.seed !== undefined) {
    warn(
      'unsupported_param',
      'The responses surface has no seed parameter; seed was dropped.',
      'seed',
    );
  }
  if (request.n !== undefined && request.n !== 1) {
    warn(
      'unsupported_param',
      'The responses surface returns a single response; n was dropped.',
      'n',
    );
  }
  if (request.presence_penalty !== undefined) {
    warn(
      'unsupported_param',
      'The responses surface has no presence_penalty; it was dropped.',
      'presence_penalty',
    );
  }
  if (request.frequency_penalty !== undefined) {
    warn(
      'unsupported_param',
      'The responses surface has no frequency_penalty; it was dropped.',
      'frequency_penalty',
    );
  }

  if (request.passthrough) {
    for (const [key, value] of Object.entries(request.passthrough)) {
      if (key in body) continue;
      body[key] = value;
    }
  }

  return { body, warnings };
}

/**
 * Flattens messages back into an item list.
 *
 * The inverse of `decodeInput`: tool calls and results are lifted out of their
 * messages and become siblings, in the order they appeared.
 */
function encodeInput(input: InputMessage[]): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];

  for (const message of input) {
    const parts: InputContentPart[] = [];

    for (const part of message.content) {
      if (part.type === 'tool_call') {
        // Flush any text accumulated before the call, so ordering survives.
        if (parts.length > 0) {
          items.push(encodeMessageItem(message.role, parts.splice(0)));
        }
        items.push({
          type: 'function_call',
          call_id: part.id,
          name: part.name,
          arguments: part.raw_arguments ?? JSON.stringify(part.arguments),
        });
        continue;
      }
      if (part.type === 'tool_result') {
        if (parts.length > 0) {
          items.push(encodeMessageItem(message.role, parts.splice(0)));
        }
        items.push({
          type: 'function_call_output',
          call_id: part.tool_call_id,
          output:
            typeof part.content === 'string'
              ? part.content
              : JSON.stringify(part.content),
        });
        continue;
      }
      parts.push(part);
    }

    if (parts.length > 0) items.push(encodeMessageItem(message.role, parts));
  }

  return items;
}

function encodeMessageItem(
  role: InputMessage['role'],
  parts: InputContentPart[],
): Record<string, unknown> {
  const content: Record<string, unknown>[] = [];

  for (const part of parts) {
    if (part.type === 'input_text') {
      // `output_text` for assistant turns, `input_text` for everything else —
      // this surface distinguishes them by direction.
      content.push({
        type: role === 'assistant' ? 'output_text' : 'input_text',
        text: part.text,
      });
      continue;
    }
    if (part.type === 'input_file') {
      content.push({
        type: 'input_file',
        ...(part.file_id !== undefined && { file_id: part.file_id }),
        ...(part.file_data !== undefined && { file_data: part.file_data }),
        ...(part.filename !== undefined && { filename: part.filename }),
      });
    }
  }

  return { role, content };
}
