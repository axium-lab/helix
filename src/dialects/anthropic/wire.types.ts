/**
 * Anthropic's wire shapes, borrowed from the official SDK.
 *
 * Same trick as the other two dialects: `import type` erases at compile time, so
 * `@anthropic-ai/sdk` stays a **devDependency** and never reaches runtime or the
 * bundle. The dialect speaks raw `fetch` through a transport and forwards unknown
 * fields verbatim; the SDK only lends it the accuracy of types Anthropic
 * maintains.
 *
 * ---
 *
 * **These types must never appear in Helix's public API.**
 *
 * An exported signature referencing one would put `@anthropic-ai/sdk` in the
 * emitted `.d.ts`, turning a devDependency into a de facto peer dependency.
 * `scripts/check-dist.mjs` fails the build if that happens. Everything crossing
 * the module boundary is a `core/` type; these stay inside the dialect.
 */

import type {
  Message,
  MessageCreateParams,
  MessageParam,
  ContentBlock,
  ContentBlockParam,
  RawMessageStreamEvent,
  Tool,
  ToolChoice,
  StopReason,
  Usage,
  MessageDeltaUsage,
} from '@anthropic-ai/sdk/resources/messages/messages';
import type { FileMetadata } from '@anthropic-ai/sdk/resources/files';
import type { ModelInfo as AnthropicModelInfo } from '@anthropic-ai/sdk/resources/models';

/**
 * `POST /v1/messages`.
 *
 * The sampling parameters are declared here by hand: SDK 1.x targets API version
 * `2026-10-21`, where `temperature`, `top_p` and `top_k` no longer exist, so its
 * `MessageCreateParams` dropped them. This dialect emits `2023-06-01` by default
 * precisely so that a translated OpenAI or Gemini request can keep them.
 */
export type MessagesRequestBody = MessageCreateParams & {
  temperature?: number;
  top_p?: number;
  top_k?: number;
};
export type MessagesResponseBody = Message;
export type MessagesMessageParam = MessageParam;
export type MessagesContentBlock = ContentBlock;
export type MessagesContentBlockParam = ContentBlockParam;
export type MessagesStreamEvent = RawMessageStreamEvent;
export type MessagesTool = Tool;
export type MessagesToolChoice = ToolChoice;
export type MessagesStopReason = StopReason;
export type MessagesUsage = Usage;
export type MessagesDeltaUsage = MessageDeltaUsage;

/** `GET /v1/models` and `GET /v1/models/{id}`. */
export type ModelBody = AnthropicModelInfo;

/** `POST /v1/files`, `GET /v1/files`, `GET /v1/files/{id}`. */
export type FileBody = FileMetadata;

/**
 * Anthropic's error envelope, identical on every endpoint.
 *
 * Hand-declared: the SDK models errors as exception classes, not as the body that
 * actually comes back. `request_id` is a top-level sibling of `error`, which is
 * where the captured 401 fixture shows it.
 */
export interface ErrorBody {
  type: 'error';
  error: {
    type: string;
    message: string;
    /** Present on some 429s, e.g. `{ error_code: "enforced_spend_limit_reached" }`. */
    details?: Record<string, unknown>;
  };
  request_id?: string;
}
