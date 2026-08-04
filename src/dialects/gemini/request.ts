/**
 * Gemini generation request ⇄ IR, both directions.
 *
 * The hardest file in the project, because Gemini disagrees with OpenAI about
 * almost everything structural. Five of the eight fixture asymmetries land here,
 * plus one that only surfaced while writing it (JSON Schema dialects, below).
 *
 * Gemini has one surface, so unlike OpenAI there is no dispatch — but the model
 * and the streaming flag are *not* in this body at all: they live in the URI, and
 * `routes.ts` handles them.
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
import { createWarner, parseMaybeJson, PROVIDER } from './shared.js';

/* ────────────────────────────── decode ────────────────────────────── */

/**
 * Synthesises a tool call id.
 *
 * **Asymmetry 1, the hard half.** Gemini never sends ids — it correlates a
 * `functionResponse` to its `functionCall` by function *name*. But
 * `InputToolCall.id` is required, because OpenAI cannot express a tool result
 * without one.
 *
 * So an id has to be invented, and a dialect is pure: no counters, no randomness,
 * no clock. Deriving it from the position in the request satisfies both — the same
 * body always yields the same ids.
 *
 * The scope of that guarantee is one request, which is all correlation needs.
 * These ids are not stable across requests and must not be persisted.
 */
function synthesiseId(contentIndex: number, partIndex: number): string {
  return `call_gemini_${contentIndex}_${partIndex}`;
}

export function decodeGenerateBody(
  body: unknown,
  model: string,
): HelixRequest {
  if (typeof body !== 'object' || body === null) {
    throw new HelixError({
      category: 'invalid_request',
      message: 'Request body must be a JSON object.',
      provider: PROVIDER,
    });
  }

  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.contents)) {
    throw new HelixError({
      category: 'invalid_request',
      message: "Missing required field: 'contents'.",
      provider: PROVIDER,
    });
  }

  // The model comes from the URI, not from here (asymmetry 7).
  const request: HelixRequest = {
    model,
    input: decodeContents(b.contents),
  };

  // **Asymmetry 6.** A field of its own, beside `contents` — which is why the IR
  // has `instructions` at all.
  const instructions = decodeSystemInstruction(b.systemInstruction);
  if (instructions !== undefined) request.instructions = instructions;

  applyGenerationConfig(request, b.generationConfig);

  const tools = decodeTools(b.tools);
  if (tools) request.tools = tools;

  const toolChoice = decodeToolConfig(b.toolConfig);
  if (toolChoice !== undefined) request.tool_choice = toolChoice;

  const passthrough = collectPassthrough(b);
  if (passthrough) request.passthrough = passthrough;

  return request;
}

function decodeContents(contents: unknown[]): InputMessage[] {
  const messages: InputMessage[] = [];

  for (const [contentIndex, entry] of contents.entries()) {
    if (typeof entry !== 'object' || entry === null) continue;
    const content = entry as Record<string, unknown>;

    // **Asymmetry 5.** Gemini's `model` is the IR's `assistant`.
    const role = content.role === 'model' ? 'assistant' : 'user';
    const parts = Array.isArray(content.parts) ? content.parts : [];
    const decoded: InputContentPart[] = [];

    for (const [partIndex, rawPart] of parts.entries()) {
      if (typeof rawPart !== 'object' || rawPart === null) continue;
      const part = rawPart as Record<string, unknown>;

      if (typeof part.text === 'string') {
        decoded.push({ type: 'input_text', text: part.text });
        continue;
      }

      if (typeof part.functionCall === 'object' && part.functionCall !== null) {
        const call = part.functionCall as Record<string, unknown>;
        if (typeof call.name !== 'string') continue;
        decoded.push({
          type: 'tool_call',
          // Gemini may send its own `id` on newer models; use it when present.
          id:
            typeof call.id === 'string' && call.id !== ''
              ? call.id
              : synthesiseId(contentIndex, partIndex),
          name: call.name,
          // **Asymmetry 2, other side.** Already an object here, so there is no
          // original string to preserve — `raw_arguments` stays absent, and
          // encoding to OpenAI will serialise it.
          arguments: call.args ?? {},
        });
        continue;
      }

      if (
        typeof part.functionResponse === 'object' &&
        part.functionResponse !== null
      ) {
        const response = part.functionResponse as Record<string, unknown>;
        if (typeof response.name !== 'string') continue;

        const result: InputToolResult = {
          type: 'tool_result',
          // No id on the wire: recover the one synthesised for the matching call.
          tool_call_id: findCallIdByName(messages, response.name) ?? '',
          name: response.name,
          content: response.response ?? null,
        };
        decoded.push(result);
        continue;
      }

      if (typeof part.inlineData === 'object' && part.inlineData !== null) {
        const data = part.inlineData as Record<string, unknown>;
        const file: InputContentPart = { type: 'input_file' };
        if (typeof data.data === 'string') file.file_data = data.data;
        if (typeof data.mimeType === 'string') file.mime_type = data.mimeType;
        decoded.push(file);
        continue;
      }

      if (typeof part.fileData === 'object' && part.fileData !== null) {
        const data = part.fileData as Record<string, unknown>;
        const file: InputContentPart = { type: 'input_file' };
        if (typeof data.fileUri === 'string') file.file_id = data.fileUri;
        if (typeof data.mimeType === 'string') file.mime_type = data.mimeType;
        decoded.push(file);
      }
    }

    if (decoded.length > 0) messages.push({ role, content: decoded });
  }

  return messages;
}

/** Finds the id of the most recent call with this name — Gemini's only key. */
function findCallIdByName(
  messages: InputMessage[],
  name: string,
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    for (const part of messages[i]?.content ?? []) {
      if (part.type === 'tool_call' && part.name === name) return part.id;
    }
  }
  return undefined;
}

function decodeSystemInstruction(instruction: unknown): string | undefined {
  if (typeof instruction === 'string') return instruction;
  if (typeof instruction !== 'object' || instruction === null) return undefined;

  const parts = (instruction as Record<string, unknown>).parts;
  if (!Array.isArray(parts)) return undefined;

  const text = parts
    .map((p) =>
      typeof p === 'object' && p !== null
        ? String((p as Record<string, unknown>).text ?? '')
        : '',
    )
    .join('');
  return text === '' ? undefined : text;
}

function applyGenerationConfig(request: HelixRequest, config: unknown): void {
  if (typeof config !== 'object' || config === null) return;
  const c = config as Record<string, unknown>;

  if (typeof c.temperature === 'number') request.temperature = c.temperature;
  if (typeof c.topP === 'number') request.top_p = c.topP;
  if (typeof c.topK === 'number') request.top_k = c.topK;
  if (typeof c.maxOutputTokens === 'number') {
    request.max_output_tokens = c.maxOutputTokens;
  }
  if (typeof c.seed === 'number') request.seed = c.seed;
  if (typeof c.candidateCount === 'number') request.n = c.candidateCount;
  if (typeof c.presencePenalty === 'number') {
    request.presence_penalty = c.presencePenalty;
  }
  if (typeof c.frequencyPenalty === 'number') {
    request.frequency_penalty = c.frequencyPenalty;
  }
  if (Array.isArray(c.stopSequences)) {
    request.stop = c.stopSequences.filter(
      (s): s is string => typeof s === 'string',
    );
  }

  const format = decodeResponseFormat(c);
  if (format) request.text = { format };

  const thinking = c.thinkingConfig as Record<string, unknown> | undefined;
  if (typeof thinking?.thinkingBudget === 'number') {
    request.reasoning = { max_tokens: thinking.thinkingBudget };
  }
}

/**
 * Reconstructs a response format from Gemini's two separate fields.
 *
 * **A ninth asymmetry, not in the fixtures README:** Gemini's schema has no name,
 * while OpenAI's `json_schema` requires one. A placeholder is supplied so the IR
 * is valid; going the other way, the name is simply dropped.
 */
function decodeResponseFormat(
  config: Record<string, unknown>,
): HelixResponseFormat | undefined {
  const mime = config.responseMimeType;
  const schema = config.responseSchema;

  if (typeof schema === 'object' && schema !== null) {
    return {
      type: 'json_schema',
      name: 'response',
      schema: schema as object,
    };
  }
  if (mime === 'application/json') return { type: 'json_object' };
  if (mime === 'text/plain') return { type: 'text' };
  return undefined;
}

/** Gemini groups declarations inside `Tool` entries; the IR keeps a flat list. */
function decodeTools(tools: unknown): HelixTool[] | undefined {
  if (!Array.isArray(tools)) return undefined;

  const out: HelixTool[] = [];
  for (const entry of tools) {
    if (typeof entry !== 'object' || entry === null) continue;
    const declarations = (entry as Record<string, unknown>).functionDeclarations;
    if (!Array.isArray(declarations)) continue;

    for (const declaration of declarations) {
      if (typeof declaration !== 'object' || declaration === null) continue;
      const d = declaration as Record<string, unknown>;
      if (typeof d.name !== 'string') continue;

      const tool: HelixTool = { type: 'function', name: d.name };
      if (typeof d.description === 'string') tool.description = d.description;
      if (typeof d.parameters === 'object' && d.parameters !== null) {
        tool.parameters = d.parameters as object;
      }
      out.push(tool);
    }
  }
  return out.length > 0 ? out : undefined;
}

function decodeToolConfig(config: unknown): HelixToolChoice | undefined {
  if (typeof config !== 'object' || config === null) return undefined;
  const calling = (config as Record<string, unknown>).functionCallingConfig;
  if (typeof calling !== 'object' || calling === null) return undefined;

  const c = calling as Record<string, unknown>;
  const allowed = Array.isArray(c.allowedFunctionNames)
    ? c.allowedFunctionNames.filter((n): n is string => typeof n === 'string')
    : [];

  switch (c.mode) {
    case 'AUTO':
      return 'auto';
    case 'NONE':
      return 'none';
    case 'ANY':
      // A single allowed name is the same intent as OpenAI's forced function.
      return allowed.length === 1 && allowed[0] !== undefined
        ? { type: 'function', name: allowed[0] }
        : 'required';
    default:
      return undefined;
  }
}

const KNOWN_FIELDS = new Set([
  'contents',
  'systemInstruction',
  'generationConfig',
  'tools',
  'toolConfig',
]);

/**
 * Unmapped fields, kept verbatim — `safetySettings` and `cachedContent` most
 * notably, which have no cross-provider equivalent but must survive a
 * Gemini → Gemini round trip.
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

export interface EncodedGenerateBody {
  body: Record<string, unknown>;
  warnings: HelixWarning[];
}

export function encodeGenerateBody(
  request: HelixRequest,
  opts?: EncodeOptions,
): EncodedGenerateBody {
  const { warn, warnings } = createWarner(opts);

  const body: Record<string, unknown> = {
    contents: encodeContents(request.input, warn),
  };

  if (request.instructions !== undefined) {
    body.systemInstruction = { parts: [{ text: request.instructions }] };
  }

  const generationConfig = encodeGenerationConfig(request, warn);
  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  if (request.tools !== undefined && request.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: request.tools.map((tool) =>
          encodeToolDeclaration(tool, warn),
        ),
      },
    ];
  }

  const toolConfig = encodeToolConfig(request.tool_choice);
  if (toolConfig) body.toolConfig = toolConfig;

  // Parameters Gemini has no way to express.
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
      'Gemini has no end-user identifier field; user was dropped.',
      'user',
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

type Warn = (
  code: HelixWarning['code'],
  message: string,
  param: string,
) => void;

function encodeContents(
  input: InputMessage[],
  warn: Warn,
): Record<string, unknown>[] {
  const contents: Record<string, unknown>[] = [];

  for (const [index, message] of input.entries()) {
    const parts: Record<string, unknown>[] = [];

    for (const part of message.content) {
      if (part.type === 'input_text') {
        parts.push({ text: part.text });
        continue;
      }

      if (part.type === 'tool_call') {
        parts.push({
          functionCall: {
            name: part.name,
            // An object here, not a string — parsed form, or the raw string
            // parsed on the spot when that is all we have.
            args: normaliseArgs(part),
          },
        });
        continue;
      }

      if (part.type === 'tool_result') {
        // Gemini correlates by name and has nowhere to put an id, so a result
        // without a name is unencodable — this is asymmetry 1 biting in the
        // direction that can actually fail.
        if (part.name === undefined || part.name === '') {
          warn(
            'unsupported_content',
            'Gemini correlates tool results by function name, which is missing from this tool_result.',
            `input[${index}]`,
          );
          continue;
        }
        parts.push({
          functionResponse: {
            name: part.name,
            response: encodeToolResultPayload(part.content),
          },
        });
        continue;
      }

      if (part.type === 'input_file') {
        if (part.file_id !== undefined) {
          parts.push({
            fileData: {
              fileUri: part.file_id,
              ...(part.mime_type !== undefined && { mimeType: part.mime_type }),
            },
          });
          continue;
        }
        if (part.file_data !== undefined) {
          if (part.mime_type === undefined) {
            warn(
              'unsupported_content',
              'Gemini requires a mime_type for inline file data; the part was dropped.',
              `input[${index}]`,
            );
            continue;
          }
          parts.push({
            inlineData: { mimeType: part.mime_type, data: String(part.file_data) },
          });
        }
      }
    }

    if (parts.length === 0) continue;

    // **Asymmetry 5, reversed.** And `system` mid-conversation has no role of its
    // own here, so it becomes a user turn rather than being dropped.
    const role = message.role === 'assistant' ? 'model' : 'user';
    contents.push({ role, parts });
  }

  return contents;
}

function normaliseArgs(part: InputToolCall): unknown {
  if (part.arguments !== undefined && part.arguments !== null) {
    return part.arguments;
  }
  return part.raw_arguments !== undefined
    ? parseMaybeJson(part.raw_arguments)
    : {};
}

/**
 * Gemini's `functionResponse.response` must be an object. A tool that returned a
 * bare string or number gets wrapped rather than rejected.
 */
function encodeToolResultPayload(content: unknown): unknown {
  if (typeof content === 'object' && content !== null && !Array.isArray(content)) {
    return content;
  }
  return { result: content };
}

function encodeGenerationConfig(
  request: HelixRequest,
  warn: Warn,
): Record<string, unknown> {
  const config: Record<string, unknown> = {};

  if (request.temperature !== undefined) config.temperature = request.temperature;
  if (request.top_p !== undefined) config.topP = request.top_p;
  if (request.top_k !== undefined) config.topK = request.top_k;
  if (request.max_output_tokens !== undefined) {
    config.maxOutputTokens = request.max_output_tokens;
  }
  if (request.stop !== undefined) config.stopSequences = request.stop;
  if (request.seed !== undefined) config.seed = request.seed;
  if (request.n !== undefined) config.candidateCount = request.n;
  if (request.presence_penalty !== undefined) {
    config.presencePenalty = request.presence_penalty;
  }
  if (request.frequency_penalty !== undefined) {
    config.frequencyPenalty = request.frequency_penalty;
  }

  const format = request.text?.format;
  if (format) {
    if (format.type === 'json_schema') {
      config.responseMimeType = 'application/json';
      config.responseSchema = sanitiseSchema(format.schema, warn);
      // Asymmetry 9: Gemini's schema has no name, so OpenAI's is lost.
      warn(
        'lossy_conversion',
        `Gemini response schemas are unnamed; the schema name '${format.name}' was dropped.`,
        'text.format.name',
      );
      if (format.strict !== undefined) {
        warn(
          'unsupported_param',
          'Gemini has no strict schema flag; text.format.strict was dropped.',
          'text.format.strict',
        );
      }
    } else if (format.type === 'json_object') {
      config.responseMimeType = 'application/json';
    } else {
      config.responseMimeType = 'text/plain';
    }
  }

  if (request.reasoning?.max_tokens !== undefined) {
    config.thinkingConfig = { thinkingBudget: request.reasoning.max_tokens };
  } else if (request.reasoning?.effort !== undefined) {
    warn(
      'lossy_conversion',
      'Gemini expresses reasoning as a token budget, not an effort level; reasoning.effort was dropped.',
      'reasoning.effort',
    );
  }

  return config;
}

function encodeToolDeclaration(
  tool: HelixTool,
  warn: Warn,
): Record<string, unknown> {
  const declaration: Record<string, unknown> = { name: tool.name };
  if (tool.description !== undefined) declaration.description = tool.description;
  if (tool.parameters !== undefined) {
    declaration.parameters = sanitiseSchema(tool.parameters, warn);
  }
  if (tool.strict !== undefined) {
    warn(
      'unsupported_param',
      `Gemini has no strict flag for function declarations; it was dropped for '${tool.name}'.`,
      'tools[].strict',
    );
  }
  return declaration;
}

/**
 * **The asymmetry that only appeared while writing this file.** Gemini accepts a
 * *subset* of OpenAPI Schema, not full JSON Schema, and **rejects the request
 * outright** on unknown keys — `additionalProperties`, `$schema`, `$ref` and
 * `strict` among them.
 *
 * OpenAI's structured-output docs actively recommend `additionalProperties:
 * false`, so a schema copied straight from an OpenAI example is a 400 on Gemini.
 * Passing it through unchanged would be a translation that fails for reasons the
 * caller cannot see, so the keys are stripped and reported.
 */
const UNSUPPORTED_SCHEMA_KEYS = new Set([
  'additionalProperties',
  '$schema',
  '$id',
  '$ref',
  'strict',
  'definitions',
  '$defs',
]);

function sanitiseSchema(schema: object, warn: Warn): object {
  const dropped: string[] = [];
  const clean = walk(schema, dropped);

  if (dropped.length > 0) {
    warn(
      'lossy_conversion',
      `Gemini accepts a subset of OpenAPI Schema and rejects unknown keys; removed ${[
        ...new Set(dropped),
      ].join(', ')}.`,
      'schema',
    );
  }
  return clean;
}

function walk(value: unknown, dropped: string[]): never | object {
  if (Array.isArray(value)) {
    return value.map((v) => walk(v, dropped)) as unknown as object;
  }
  if (typeof value !== 'object' || value === null) {
    return value as unknown as object;
  }

  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) {
      dropped.push(key);
      continue;
    }
    out[key] =
      typeof child === 'object' && child !== null ? walk(child, dropped) : child;
  }
  return out;
}

function encodeToolConfig(
  choice: HelixToolChoice | undefined,
): Record<string, unknown> | undefined {
  if (choice === undefined) return undefined;

  if (choice === 'auto') {
    return { functionCallingConfig: { mode: 'AUTO' } };
  }
  if (choice === 'none') {
    return { functionCallingConfig: { mode: 'NONE' } };
  }
  if (choice === 'required') {
    return { functionCallingConfig: { mode: 'ANY' } };
  }
  return {
    functionCallingConfig: {
      mode: 'ANY',
      allowedFunctionNames: [choice.name],
    },
  };
}
