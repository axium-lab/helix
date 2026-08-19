/**
 * Gemini's wire shapes.
 *
 * Same rule as the OpenAI dialect: borrowed via `import type` so `@google/genai`
 * stays a devDependency and never reaches runtime, and **never exposed in Helix's
 * public API**, or the emitted `.d.ts` would make it a peer dependency for every
 * consumer.
 *
 * ---
 *
 * The SDK is only a partial fit here, unlike OpenAI's. `Content`, `Part`,
 * `Candidate` and the tool types match the REST wire exactly, so they are
 * imported. But the request *envelope* does not exist in the SDK at all: its
 * `GenerateContentParameters` is `{ model, contents, config }`, a client-side
 * shape that gets rearranged into the REST body internally. The REST body puts
 * `systemInstruction` and `generationConfig` at the top level and carries no
 * `model` field, since the model travels in the URI.
 *
 * So the envelopes below are hand-declared, and marked where they are.
 */

import type {
  Candidate,
  Content,
  FunctionDeclaration,
  GenerationConfig,
  Part,
  SafetyRating,
  SafetySetting,
  Tool,
  ToolConfig,
} from '@google/genai';

export type { Candidate, Content, Part, Tool, ToolConfig, GenerationConfig };
export type { FunctionDeclaration, SafetySetting, SafetyRating };

/**
 * `POST /v1beta/models/{model}:generateContent` request body. **Hand-declared** —
 * see the note above.
 *
 * Note what is absent: no `model` (it is in the URI) and no `stream` (streaming is
 * a different verb).
 */
export interface GenerateContentBody {
  contents: Content[];
  /** A `Content` rather than a string, though only its `parts` are used. */
  systemInstruction?: Content;
  generationConfig?: GenerationConfig;
  tools?: Tool[];
  toolConfig?: ToolConfig;
  safetySettings?: SafetySetting[];
  cachedContent?: string;
}

/**
 * `generateContent` response body. **Hand-declared**: the SDK models this as a
 * class with helper accessors (`.text`, `.functionCalls`), not as the wire shape.
 *
 * `candidates` is optional because a prompt-level block returns none at all, and
 * `usageMetadata` counts are individually optional because Gemini omits fields
 * rather than sending zeros — a safety block has no `candidatesTokenCount`.
 */
export interface GenerateContentResponseBody {
  candidates?: Candidate[];
  promptFeedback?: {
    blockReason?: string;
    safetyRatings?: SafetyRating[];
  };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
    // An addend of `totalTokenCount` alongside prompt, candidates and thoughts —
    // not a slice of `promptTokenCount`. Google counts it as input: "tokens in the
    // results from tool executions, which are provided back to the model as
    // input". `toolUsePromptTokensDetails` stays out, with the other per-modality
    // arrays.
    toolUsePromptTokenCount?: number;
    promptTokensDetails?: { modality?: string; tokenCount?: number }[];
    candidatesTokensDetails?: { modality?: string; tokenCount?: number }[];
  };
  modelVersion?: string;
  responseId?: string;
}

/** `GET /v1beta/models` response body. */
export interface ModelListBody {
  models?: GeminiModel[];
  nextPageToken?: string;
}

/**
 * A model entry. Hand-declared rather than using the SDK's `Model`, because the
 * REST fields are named differently (`name`, `displayName`,
 * `supportedGenerationMethods`) from the SDK's normalised view.
 */
export interface GeminiModel {
  /** Fully qualified: `models/gemini-3.6-flash`. */
  name: string;
  version?: string;
  displayName?: string;
  description?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods?: string[];
  temperature?: number;
  maxTemperature?: number;
  topP?: number;
  topK?: number;
  thinking?: boolean;
}

/**
 * Google's standard error envelope, shared across all their APIs.
 *
 * `details` is a loose array of type-tagged objects (`QuotaFailure`, `RetryInfo`,
 * `ErrorInfo`), which is where the useful specifics live — the captured 429
 * fixture carries a `retryDelay` in there.
 */
export interface ErrorBody {
  error: {
    code: number;
    message: string;
    /** `INVALID_ARGUMENT`, `RESOURCE_EXHAUSTED`, `PERMISSION_DENIED`… */
    status?: string;
    details?: Record<string, unknown>[];
  };
}
