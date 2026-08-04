/**
 * `POST /v1/chat/completions` ⇄ IR, both directions.
 *
 * Decode and encode live together because they are one mapping. Split across two
 * files, a field added to one side quietly stops round-tripping on the other.
 *
 * This is the surface virtually every client speaks today, and the more awkward
 * of OpenAI's two: tool calls hang off the message rather than sitting in the
 * content, tool results get their own role, and system prompts are just messages.
 * Three of the eight fixture asymmetries are resolved here.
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
import type { ChatRequestBody, ChatMessage, ChatToolCall } from './wire.types.ts';

const PROVIDER = 'openai';

/* ────────────────────────────── decode ────────────────────────────── */

export interface DecodedChatBody {
  request: HelixRequest;
  stream: boolean;
}

export function decodeChatBody(body: unknown): DecodedChatBody {
  if (typeof body !== 'object' || body === null) {
    throw new HelixError({
      category: 'invalid_request',
      message: 'Request body must be a JSON object.',
      provider: PROVIDER,
    });
  }

  const b = body as ChatRequestBody & Record<string, unknown>;

  if (typeof b.model !== 'string' || b.model === '') {
    throw new HelixError({
      category: 'invalid_request',
      message: "Missing required parameter: 'model'.",
      provider: PROVIDER,
    });
  }
  if (!Array.isArray(b.messages)) {
    throw new HelixError({
      category: 'invalid_request',
      message: "Missing required parameter: 'messages'.",
      provider: PROVIDER,
    });
  }

  const { instructions, input } = splitMessages(b.messages);

  const request: HelixRequest = { model: b.model, input };

  if (instructions !== undefined) request.instructions = instructions;

  // `max_tokens` is deprecated in favour of `max_completion_tokens`, but both are
  // still sent in the wild, so accept either and prefer the newer one.
  const maxTokens = b.max_completion_tokens ?? b.max_tokens;
  if (typeof maxTokens === 'number') request.max_output_tokens = maxTokens;

  if (typeof b.temperature === 'number') request.temperature = b.temperature;
  if (typeof b.top_p === 'number') request.top_p = b.top_p;
  if (typeof b.seed === 'number') request.seed = b.seed;
  if (typeof b.n === 'number') request.n = b.n;
  if (typeof b.presence_penalty === 'number') {
    request.presence_penalty = b.presence_penalty;
  }
  if (typeof b.frequency_penalty === 'number') {
    request.frequency_penalty = b.frequency_penalty;
  }
  if (typeof b.user === 'string') request.user = b.user;
  if (typeof b.parallel_tool_calls === 'boolean') {
    request.parallel_tool_calls = b.parallel_tool_calls;
  }

  // `stop` is a bare string or an array on the wire; the IR is always an array.
  if (typeof b.stop === 'string') request.stop = [b.stop];
  else if (Array.isArray(b.stop)) {
    request.stop = b.stop.filter((s): s is string => typeof s === 'string');
  }

  const tools = decodeTools(b.tools);
  if (tools) request.tools = tools;

  const toolChoice = decodeToolChoice(b.tool_choice);
  if (toolChoice !== undefined) request.tool_choice = toolChoice;

  const format = decodeResponseFormat(b.response_format);
  if (format) request.text = { format };

  const passthrough = collectPassthrough(b);
  if (passthrough) request.passthrough = passthrough;

  return { request, stream: b.stream === true };
}

/**
 * Splits the message list into a system prompt and the conversation.
 *
 * **Asymmetry 6.** Gemini needs the system prompt in a field of its own, so the IR
 * has one — but OpenAI allows `system` messages anywhere. The rule (documented on
 * `HelixRequest.instructions`): a contiguous run at the *start* is lifted out;
 * any appearing mid-conversation stay as messages, because collapsing them would
 * move them.
 */
function splitMessages(messages: ChatMessage[]): {
  instructions: string | undefined;
  input: InputMessage[];
} {
  const leading: string[] = [];
  let i = 0;

  while (i < messages.length) {
    const m = messages[i];
    if (!m || (m.role !== 'system' && m.role !== 'developer')) break;
    leading.push(flattenText(m.content));
    i += 1;
  }

  const rest = messages.slice(i);
  const input: InputMessage[] = [];

  for (const m of rest) {
    const decoded = decodeMessage(m, input);
    if (decoded) input.push(decoded);
  }

  return {
    instructions: leading.length > 0 ? leading.join('\n\n') : undefined,
    input,
  };
}

/**
 * `previous` is read, not written: a `tool` message carries only an id, so the
 * function name has to be recovered from the tool call that requested it.
 * That name is what Gemini correlates on (**asymmetry 1**), and without it a
 * translation to Gemini would have nothing to match.
 */
function decodeMessage(
  m: ChatMessage,
  previous: InputMessage[],
): InputMessage | null {
  if (m.role === 'tool') {
    const toolCallId = m.tool_call_id;
    const result: InputToolResult = {
      type: 'tool_result',
      tool_call_id: toolCallId,
      content: parseMaybeJson(flattenText(m.content)),
    };
    const name = findToolCallName(previous, toolCallId);
    if (name !== undefined) result.name = name;

    // Wrapped in a `user` message: the IR has no `tool` role, since the part
    // already says what it is. Anthropic and Gemini both do it this way.
    return { role: 'user', content: [result] };
  }

  if (m.role === 'assistant') {
    const content: InputContentPart[] = [];
    const text = flattenText(m.content);
    if (text) content.push({ type: 'input_text', text });
    for (const call of m.tool_calls ?? []) {
      const part = decodeToolCall(call);
      if (part) content.push(part);
    }
    return content.length > 0 ? { role: 'assistant', content } : null;
  }

  if (m.role === 'system' || m.role === 'developer') {
    // Mid-conversation, so it stays where it is.
    return { role: m.role, content: [{ type: 'input_text', text: flattenText(m.content) }] };
  }

  // `user`.
  return { role: 'user', content: decodeUserContent(m.content) };
}

function decodeUserContent(content: unknown): InputContentPart[] {
  if (typeof content === 'string') {
    return [{ type: 'input_text', text: content }];
  }
  if (!Array.isArray(content)) return [];

  const parts: InputContentPart[] = [];
  for (const p of content) {
    if (typeof p !== 'object' || p === null) continue;
    const part = p as Record<string, unknown>;

    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push({ type: 'input_text', text: part.text });
      continue;
    }
    if (part.type === 'file' && typeof part.file === 'object' && part.file) {
      const file = part.file as Record<string, unknown>;
      const out: InputContentPart = { type: 'input_file' };
      if (typeof file.file_id === 'string') out.file_id = file.file_id;
      if (typeof file.file_data === 'string') out.file_data = file.file_data;
      if (typeof file.filename === 'string') out.filename = file.filename;
      parts.push(out);
      continue;
    }
    if (part.type === 'image_url' && typeof part.image_url === 'object' && part.image_url) {
      const img = part.image_url as Record<string, unknown>;
      if (typeof img.url === 'string') {
        parts.push({ type: 'input_file', file_data: img.url });
      }
    }
  }
  return parts;
}

function decodeToolCall(call: ChatToolCall): InputToolCall | null {
  // Custom (non-function) tool calls exist on newer OpenAI models and have no
  // cross-provider equivalent; they survive in the raw payload, not the IR.
  if (call.type !== 'function') return null;

  const raw = call.function.arguments;
  return {
    type: 'tool_call',
    id: call.id,
    name: call.function.name,
    arguments: parseMaybeJson(raw),
    // **Asymmetry 2.** Kept verbatim so an OpenAI → OpenAI round trip is
    // byte-exact: re-serialising the parsed object would not preserve key order.
    raw_arguments: raw,
  };
}

function findToolCallName(
  messages: InputMessage[],
  toolCallId: string,
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    for (const part of messages[i]?.content ?? []) {
      if (part.type === 'tool_call' && part.id === toolCallId) return part.name;
    }
  }
  return undefined;
}

function decodeTools(tools: unknown): HelixTool[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;

  const out: HelixTool[] = [];
  for (const t of tools) {
    if (typeof t !== 'object' || t === null) continue;
    const tool = t as Record<string, unknown>;
    if (tool.type !== 'function') continue;

    const fn = tool.function as Record<string, unknown> | undefined;
    if (!fn || typeof fn.name !== 'string') continue;

    // The IR hoists what OpenAI nests under `function`.
    const entry: HelixTool = { type: 'function', name: fn.name };
    if (typeof fn.description === 'string') entry.description = fn.description;
    if (typeof fn.parameters === 'object' && fn.parameters !== null) {
      entry.parameters = fn.parameters as object;
    }
    if (typeof fn.strict === 'boolean') entry.strict = fn.strict;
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
    const fn = c.function as Record<string, unknown> | undefined;
    if (typeof fn?.name === 'string') {
      return { type: 'function', name: fn.name };
    }
  }
  return undefined;
}

function decodeResponseFormat(format: unknown): HelixResponseFormat | undefined {
  if (typeof format !== 'object' || format === null) return undefined;
  const f = format as Record<string, unknown>;

  if (f.type === 'text') return { type: 'text' };
  if (f.type === 'json_object') return { type: 'json_object' };
  if (f.type === 'json_schema') {
    const schema = f.json_schema as Record<string, unknown> | undefined;
    if (typeof schema?.name === 'string' && typeof schema.schema === 'object') {
      const out: HelixResponseFormat = {
        type: 'json_schema',
        name: schema.name,
        schema: schema.schema as object,
      };
      if (typeof schema.strict === 'boolean') out.strict = schema.strict;
      return out;
    }
  }
  return undefined;
}

/** Fields this dialect maps explicitly. Anything else is passthrough. */
const KNOWN_FIELDS = new Set([
  'model',
  'messages',
  'stream',
  'temperature',
  'top_p',
  'max_tokens',
  'max_completion_tokens',
  'stop',
  'seed',
  'n',
  'presence_penalty',
  'frequency_penalty',
  'user',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'response_format',
]);

/**
 * Everything unrecognised, kept verbatim.
 *
 * This is what stops the silent loss that made v0.1 unusable as a translator:
 * `logprobs`, `stream_options`, `service_tier`, and anything OpenAI ships next
 * week all land here instead of vanishing.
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

function flattenText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  return content
    .map((p) => {
      if (typeof p === 'string') return p;
      if (typeof p === 'object' && p !== null) {
        const part = p as Record<string, unknown>;
        if (typeof part.text === 'string') return part.text;
      }
      return '';
    })
    .join('');
}

/**
 * Tool payloads arrive as strings on this surface but as objects on Gemini, and
 * the IR keeps whichever is truer. A string that happens to be JSON is parsed so
 * the value is usable by any dialect; anything else stays a string.
 */
function parseMaybeJson(text: string): unknown {
  if (text === '') return '';
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/* ────────────────────────────── encode ────────────────────────────── */

export interface EncodedChatBody {
  body: Record<string, unknown>;
  warnings: HelixWarning[];
}

export function encodeChatBody(
  request: HelixRequest,
  stream: boolean,
  opts?: EncodeOptions,
): EncodedChatBody {
  const warnings: HelixWarning[] = [];
  const onUnsupported = opts?.onUnsupported ?? 'warn';

  const warn = (code: HelixWarning['code'], message: string, param: string) => {
    if (onUnsupported === 'ignore') return;
    if (onUnsupported === 'throw') {
      throw new HelixError({
        category: 'invalid_request',
        message,
        provider: PROVIDER,
        meta: { param },
      });
    }
    warnings.push({ code, message, param });
  };

  const body: Record<string, unknown> = {
    model: request.model,
    messages: encodeMessages(request),
  };

  if (stream) body.stream = true;

  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.top_p !== undefined) body.top_p = request.top_p;
  // `max_tokens` rather than `max_completion_tokens`: this dialect also talks to
  // Groq, Ollama and OpenRouter through OpenAICompatibleTransport, and many of
  // them only implement the older name.
  if (request.max_output_tokens !== undefined) {
    body.max_tokens = request.max_output_tokens;
  }
  if (request.stop !== undefined) body.stop = request.stop;
  if (request.seed !== undefined) body.seed = request.seed;
  if (request.n !== undefined) body.n = request.n;
  if (request.presence_penalty !== undefined) {
    body.presence_penalty = request.presence_penalty;
  }
  if (request.frequency_penalty !== undefined) {
    body.frequency_penalty = request.frequency_penalty;
  }
  if (request.user !== undefined) body.user = request.user;
  if (request.parallel_tool_calls !== undefined) {
    body.parallel_tool_calls = request.parallel_tool_calls;
  }

  if (request.tools !== undefined) {
    body.tools = request.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description !== undefined && { description: t.description }),
        ...(t.parameters !== undefined && { parameters: t.parameters }),
        ...(t.strict !== undefined && { strict: t.strict }),
      },
    }));
  }

  if (request.tool_choice !== undefined) {
    body.tool_choice =
      typeof request.tool_choice === 'string'
        ? request.tool_choice
        : { type: 'function', function: { name: request.tool_choice.name } };
  }

  const format = request.text?.format;
  if (format) {
    body.response_format =
      format.type === 'json_schema'
        ? {
            type: 'json_schema',
            json_schema: {
              name: format.name,
              schema: format.schema,
              ...(format.strict !== undefined && { strict: format.strict }),
            },
          }
        : { type: format.type };
  }

  // Parameters with no home on this surface.
  if (request.top_k !== undefined) {
    warn(
      'unsupported_param',
      'OpenAI chat completions has no top_k parameter; it was dropped.',
      'top_k',
    );
  }
  if (request.reasoning !== undefined) {
    warn(
      'unsupported_param',
      'Reasoning controls are not expressible on chat/completions; use the responses surface.',
      'reasoning',
    );
  }

  if (request.passthrough) {
    for (const [key, value] of Object.entries(request.passthrough)) {
      // Never let passthrough overwrite a field we mapped deliberately.
      if (key in body) continue;
      body[key] = value;
    }
  }

  return { body, warnings };
}

/**
 * Rebuilds OpenAI's message list from the IR.
 *
 * Two shape changes, both undoing what `decode` did:
 *
 * - `instructions` becomes a leading `system` message.
 * - A `user` message holding `tool_result` parts is split out into standalone
 *   `role: "tool"` messages, because this surface has no way to carry a result
 *   inside a user turn.
 */
function encodeMessages(request: HelixRequest): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];

  if (request.instructions !== undefined) {
    messages.push({ role: 'system', content: request.instructions });
  }

  for (const message of request.input) {
    const results = message.content.filter(
      (p): p is InputToolResult => p.type === 'tool_result',
    );
    const others = message.content.filter((p) => p.type !== 'tool_result');

    for (const result of results) {
      messages.push({
        role: 'tool',
        tool_call_id: result.tool_call_id,
        content:
          typeof result.content === 'string'
            ? result.content
            : JSON.stringify(result.content),
      });
    }

    if (others.length === 0) continue;

    if (message.role === 'assistant') {
      messages.push(encodeAssistant(others));
      continue;
    }

    const text = others
      .filter((p): p is Extract<InputContentPart, { type: 'input_text' }> =>
        p.type === 'input_text',
      )
      .map((p) => p.text)
      .join('');
    const files = others.filter((p) => p.type === 'input_file');

    if (files.length === 0) {
      messages.push({ role: message.role, content: text });
      continue;
    }

    const parts: Record<string, unknown>[] = [];
    if (text) parts.push({ type: 'text', text });
    for (const f of files) {
      if (f.type !== 'input_file') continue;
      parts.push({
        type: 'file',
        file: {
          ...(f.file_id !== undefined && { file_id: f.file_id }),
          ...(f.file_data !== undefined && { file_data: f.file_data }),
          ...(f.filename !== undefined && { filename: f.filename }),
        },
      });
    }
    messages.push({ role: message.role, content: parts });
  }

  return messages;
}

function encodeAssistant(parts: InputContentPart[]): Record<string, unknown> {
  const text = parts
    .filter((p): p is Extract<InputContentPart, { type: 'input_text' }> =>
      p.type === 'input_text',
    )
    .map((p) => p.text)
    .join('');
  const calls = parts.filter((p): p is InputToolCall => p.type === 'tool_call');

  const out: Record<string, unknown> = { role: 'assistant' };
  // `null` rather than omitted: that is what OpenAI sends when a turn is only
  // tool calls, and the captured fixture confirms it.
  out.content = text === '' && calls.length > 0 ? null : text;

  if (calls.length > 0) {
    out.tool_calls = calls.map((c) => ({
      id: c.id,
      type: 'function',
      function: {
        name: c.name,
        // Prefer the original string; only re-serialise when there wasn't one.
        arguments: c.raw_arguments ?? JSON.stringify(c.arguments),
      },
    }));
  }

  return out;
}
