/**
 * The common language — the IR.
 *
 * Data shapes only, with one exception (`normalizeHeaders`, which enforces the
 * header contract declared in `wire.ts`). Nothing here knows about URLs,
 * credentials or any specific provider.
 *
 * These types are the irreversible decision of the project: every dialect and
 * every consumer hangs off them.
 *
 * Grows one phase at a time. Still to land: `errors.ts`.
 */

export { HelixObject } from './object.js';
export type { HelixObjectKind } from './object.js';

export { normalizeHeaders } from './wire.js';
export type { HttpMethod, WireRequest, WireResponse } from './wire.js';

export type { DialectName, WireSurface, RequestSource } from './surface.js';

export type {
  HelixRequest,
  HelixRole,
  InputMessage,
  InputContentPart,
  InputText,
  InputFile,
  InputToolCall,
  InputToolResult,
  HelixTool,
  HelixToolChoice,
  HelixResponseFormat,
} from './request.js';

export type {
  DecodedRequest,
  DecodedOperation,
  HelixOperationName,
} from './operation.js';

export type {
  HelixResponse,
  HelixResponseMetadata,
  HelixResponseStatus,
  HelixFinishReason,
  HelixUsage,
  OutputItem,
  OutputMessage,
  OutputContentPart,
  OutputText,
  OutputRefusal,
  OutputToolCall,
  OutputReasoning,
} from './response.js';

export type {
  HelixEvent,
  HelixEventType,
  HelixDelta,
  ResponseStartEvent,
  ContentStartEvent,
  ContentDeltaEvent,
  ContentStopEvent,
  ResponseDeltaEvent,
  ResponseDoneEvent,
} from './events.js';
