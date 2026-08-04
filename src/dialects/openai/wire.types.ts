/**
 * OpenAI's wire shapes, borrowed from the official SDK.
 *
 * The trick: `import type` erases completely at compile time, so the `openai`
 * package stays a **devDependency** and never reaches runtime or the bundle. We
 * get the accuracy of types maintained by OpenAI without depending on their
 * client, which is what lets the dialect speak raw `fetch` and forward unknown
 * fields verbatim.
 *
 * ---
 *
 * **These types must never appear in Helix's public API.**
 *
 * If an exported signature referenced one, the emitted `.d.ts` would reference
 * `openai` too, and every consumer would need it installed — turning a
 * devDependency into a de facto peer dependency. Everything crossing the module
 * boundary is a `core/` type; these stay inside the dialect.
 *
 * The safe pattern, used throughout this dialect: annotate return types
 * explicitly with `core/` types rather than letting inference leak these outward.
 */

import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateParams,
  ChatCompletionMessageParam,
  ChatCompletionTool,
  ChatCompletionMessageToolCall,
} from 'openai/resources/chat/completions/completions';
import type {
  Response as OpenAIResponse,
  ResponseCreateParams,
} from 'openai/resources/responses/responses';
import type { Model } from 'openai/resources/models';

/** `POST /v1/chat/completions` — what nearly every client sends today. */
export type ChatRequestBody = ChatCompletionCreateParams;
export type ChatResponseBody = ChatCompletion;
/** One SSE frame of a streamed chat completion. */
export type ChatChunk = ChatCompletionChunk;
export type ChatMessage = ChatCompletionMessageParam;
export type ChatTool = ChatCompletionTool;
export type ChatToolCall = ChatCompletionMessageToolCall;

/** `POST /v1/responses` — the newer surface. */
export type ResponsesRequestBody = ResponseCreateParams;
export type ResponsesResponseBody = OpenAIResponse;

/** `GET /v1/models` and `GET /v1/models/{id}`. */
export type ModelBody = Model;
export interface ModelListBody {
  object: 'list';
  data: Model[];
}

/**
 * OpenAI's error envelope, identical across both surfaces.
 *
 * Hand-declared rather than imported: the SDK models errors as exception classes,
 * not as the wire shape, and this is what actually comes back in the body. Kept
 * loose (`string | null`) because the fields are inconsistently populated —
 * `param` and `code` are frequently null, as the captured 401 fixture shows.
 */
export interface ErrorBody {
  error: {
    message: string;
    type: string | null;
    param?: string | null;
    code?: string | null;
  };
}
