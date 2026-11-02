/**
 * The request IR.
 *
 * A **superset of the wire**, not an ergonomic simplification. Every parameter a
 * client might send has to survive the trip through the pivot, or translation
 * silently drops it — which is exactly how v0.1 failed, with a 6-field request
 * type. Ergonomics belong to the `Helix` class, not here.
 *
 * The shape below is driven by the eight asymmetries documented in
 * `tests/fixtures/README.md`. Where a comment cites one, that is a real
 * divergence between OpenAI and Gemini captured in a fixture, not a
 * hypothetical.
 */

/**
 * Canonical roles.
 *
 * Deliberately **no `tool` role**, even though OpenAI has one. In this IR a tool
 * result is a content part, so the role would be redundant — and it is the shape
 * 2 of the 3 dialects already use (Anthropic puts `tool_result` in a `user`
 * message, Gemini puts `functionResponse` in a `user` part). `openai` splits
 * them back out into `role: "tool"` messages when encoding.
 *
 * `model` is not here either: it is Gemini's name for `assistant` (asymmetry 5),
 * and the IR normalises it away.
 */
export type HelixRole = 'user' | 'assistant' | 'system' | 'developer';

/** Plain text. */
export interface InputText {
  type: 'input_text';
  text: string;
}

/**
 * A file, either referenced by id or inlined.
 *
 * `file_id` is the portable path and works everywhere. `file_data` is inline
 * bytes, which Gemini rejects outright — a case for `EncodeOptions`, not for
 * silently dropping the part.
 */
export interface InputFile {
  type: 'input_file';
  file_id?: string;
  file_data?: Uint8Array | string;
  /** Required by Gemini for inline data; OpenAI infers it. */
  mime_type?: string;
  filename?: string;
}

/**
 * A tool call the model previously made, replayed back as context.
 *
 * **Asymmetry 2** lives here. OpenAI sends arguments as a JSON *string*
 * (`"{\"city\":\"Paris\"}"`), Gemini as a JSON *object*. Storing only one form
 * loses information: parse-then-reserialise does not preserve key order or
 * numeric formatting, so an OpenAI → OpenAI round-trip would not be byte-exact.
 *
 * So both are kept. `arguments` is the parsed value every dialect can use;
 * `raw_arguments` is the original string, present only when the source dialect
 * supplied one, and preferred on the way back out when it is.
 */
export interface InputToolCall {
  type: 'tool_call';
  /**
   * Provider-assigned id. Gemini never sends one (**asymmetry 1**), so when
   * decoding Gemini this is synthesised — see `InputToolResult.name`.
   */
  id: string;
  name: string;
  arguments: unknown;
  raw_arguments?: string;
  /**
   * The replay half of `OutputToolCall.signature`, and the field that makes a
   * multi-turn tool exchange work on `generateContent` at all: without it the
   * second turn is a 400. See `OutputToolCall.signature` for the measurement and
   * for why this lives on the call rather than on a reasoning block.
   */
  signature?: string;
}

/**
 * The result of a tool call, travelling back into the model.
 *
 * This is the part that breaks naive IRs, and the reason it carries **both** an
 * id and a name (**asymmetry 1**):
 *
 * - OpenAI correlates by `tool_call_id` and ignores the name.
 * - Gemini has no ids at all and correlates by function `name` only.
 *
 * Carrying one field alone makes a round-trip lossy in one direction. Carrying
 * both means each dialect reads what it needs, and decoding Gemini fills `id` by
 * matching the preceding `tool_call` with the same name.
 */
export interface InputToolResult {
  type: 'tool_result';
  tool_call_id: string;
  /** Function name. Required when encoding to Gemini. */
  name?: string;
  /**
   * The payload the tool returned. Kept as `unknown` because OpenAI sends a
   * string and Gemini sends an object, and forcing either would lose data.
   */
  content: unknown;
  /** Anthropic marks failed tool results explicitly; others encode it in the payload. */
  is_error?: boolean;
}

/**
 * Reasoning the model produced earlier, replayed back as context.
 *
 * The input-side twin of `OutputReasoning`, and it exists because **replaying a
 * tool call without it is rejected**. Verified against Gemini's Interactions API
 * on 2026-08-10: a second turn carrying `function_call` + `function_result` but no
 * preceding `thought` step answers `400 Request contains an invalid argument`,
 * while the identical request with the thought step succeeds. `generateContent`
 * fails the same way, with a blunter message about a missing `thought_signature`.
 *
 * So `signature` is the point of this part; `text` is optional and often absent —
 * a thought step frequently carries a signature and no summary at all. A dialect
 * that cannot express it should warn rather than drop it silently, because the
 * consequence is a failed request rather than a slightly different one.
 */
export interface InputReasoning {
  type: 'reasoning';
  text?: string;
  /** Opaque, provider-issued, and validated server-side. Never synthesise one. */
  signature?: string;
}

export type InputContentPart =
  | InputText
  | InputFile
  | InputToolCall
  | InputToolResult
  | InputReasoning;

export interface InputMessage {
  role: HelixRole;
  content: InputContentPart[];
}

/**
 * A tool the model may call.
 *
 * Normalised from three shapes: OpenAI's `{ type, function: { … } }`, Gemini's
 * `{ functionDeclarations: [ … ] }` and Anthropic's `{ name, input_schema }`.
 * Note Gemini groups declarations into one array while the others list tools
 * flat — a grouping the dialect handles, not the IR.
 */
export interface HelixTool {
  type: 'function';
  name: string;
  description?: string;
  /** JSON Schema for the arguments. */
  parameters?: object;
  /** OpenAI-style strict schema adherence. */
  strict?: boolean;
}

/**
 * `auto` — model decides. `none` — never call. `required` — must call something.
 * `{ name }` — must call this one.
 *
 * Maps to Gemini's `AUTO` / `NONE` / `ANY` (+ `allowedFunctionNames`) and to
 * Anthropic's `{ type: 'auto' | 'any' | 'tool' }`.
 */
export type HelixToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; name: string };

/** `json_schema` maps to Gemini's `responseMimeType` + `responseSchema`. */
export type HelixResponseFormat =
  | { type: 'text' }
  | { type: 'json_object' }
  | { type: 'json_schema'; name: string; schema: object; strict?: boolean };

export interface HelixRequest {
  model: string;
  input: InputMessage[];

  /**
   * The system prompt, as its own channel — which is what Gemini requires
   * (`systemInstruction` sits beside `contents`, **asymmetry 6**).
   *
   * The rule, because OpenAI allows `system` messages anywhere in the list:
   * a contiguous run of `system`/`developer` messages at the *start* is lifted
   * into this field when decoding; any that appear mid-conversation stay as
   * `input` messages, since collapsing them here would lose their position.
   * A dialect encoding to a provider without a separate channel puts this back
   * as a leading message.
   */
  instructions?: string;

  tools?: HelixTool[];
  tool_choice?: HelixToolChoice;
  /** OpenAI-only today; Gemini has no equivalent and will warn. */
  parallel_tool_calls?: boolean;

  temperature?: number;
  top_p?: number;
  /** Gemini and Anthropic have it, OpenAI does not. */
  top_k?: number;
  max_output_tokens?: number;
  /** Always an array here; OpenAI accepts a bare string on the wire. */
  stop?: string[];
  seed?: number;
  /** Gemini's `candidateCount`. Anthropic has no equivalent. */
  n?: number;
  presence_penalty?: number;
  frequency_penalty?: number;

  text?: { format?: HelixResponseFormat };
  reasoning?: {
    /**
     * `minimal` is here for Gemini's `thinking_level`, whose lowest setting is
     * "little to no thinking" rather than "off" — distinct from omitting the
     * field, and not expressible by `low`.
     *
     * `xhigh` and `max` are Anthropic's `output_config.effort` levels above
     * `high`. A dialect whose ladder stops at `high` clamps them down with a
     * `lossy_conversion` warning rather than dropping the field.
     */
    effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    max_tokens?: number;
    /** Gemini's `thinking_summaries`: whether to return thought summaries. */
    summary?: 'auto' | 'none';
  };

  /**
   * Whether the provider should keep the response as a fetchable resource.
   *
   * These three only mean anything on a surface that stores responses — Gemini's
   * Interactions API, OpenAI's `/v1/responses` — and are what make
   * `responses.get` / `.cancel` / `.delete` reachable. A dialect encoding to a
   * stateless surface warns rather than dropping them silently.
   */
  store?: boolean;
  /** Run without holding the connection open; poll or await a webhook instead. */
  background?: boolean;
  /**
   * Continue from a stored response instead of resending the history.
   *
   * Gemini's `previous_interaction_id`, OpenAI's `previous_response_id`. The IR
   * takes the neutral name, as with `responses.*` above.
   */
  previous_response_id?: string;

  /** End-user identifier. OpenAI's `user`, Anthropic's `metadata.user_id`. */
  user?: string;

  /**
   * Whatever the source dialect did not recognise, kept verbatim.
   *
   * This is what stops the silent loss that made v0.1 unusable as a translator.
   * `decodeRequest` puts unmapped top-level fields here (Gemini's
   * `safetySettings`, OpenAI's `logprobs`, anything added by a provider after
   * this file was written) and `encodeRequest` decides whether to forward them —
   * which is safe when the target is the same dialect, and a judgement call
   * governed by `EncodeOptions` when it is not.
   */
  passthrough?: Record<string, unknown>;
}
