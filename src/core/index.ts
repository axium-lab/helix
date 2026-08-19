/**
 * The common language — the IR.
 *
 * Data shapes only, with two exceptions: `normalizeHeaders`, which enforces the
 * header contract declared in `wire.ts`, and `emptyUsage`, which builds the zero
 * value the required `HelixUsage` needs. Nothing here knows about URLs,
 * credentials or any specific provider.
 *
 * These types are the irreversible decision of the project: every dialect and
 * every consumer hangs off them.
 *
 * Complete for text generation. `file.ts` and `model.ts` land with the resource
 * phase.
 */

export { HelixObject } from './object.js';
export type { HelixObjectKind } from './object.js';

export { normalizeHeaders, isMultipartBody } from './wire.js';
export type {
  HttpMethod,
  WireRequest,
  WireResponse,
  MultipartBody,
  MultipartPart,
} from './wire.js';

export type { DialectName, WireSurface, RequestSource } from './surface.js';

export { FULL_CAPABILITIES } from './capabilities.js';
export type { Capabilities } from './capabilities.js';

export type { ModelInfo } from './model.js';
export type {
  FileObject,
  FilesCreateParams,
  HelixFilePurpose,
  HelixFileStatus,
} from './file.js';

export type {
  HelixRequest,
  HelixRole,
  InputMessage,
  InputContentPart,
  InputText,
  InputFile,
  InputToolCall,
  InputToolResult,
  InputReasoning,
  HelixTool,
  HelixToolChoice,
  HelixResponseFormat,
} from './request.js';

export {
  ResponseAccumulator,
  eventsToResponse,
} from './events-to-response.js';

export { expectOperation } from './operation.js';
export type {
  DecodedRequest,
  DecodedOperation,
  DecodedResponse,
  HelixOperationName,
} from './operation.js';

export { emptyUsage } from './usage.js';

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
  ErrorEvent,
} from './events.js';

export { HelixError, isHelixError, defaultStatusFor } from './errors.js';
export type { HelixErrorCategory, HelixErrorInit } from './errors.js';

export type {
  HelixWarning,
  HelixWarningCode,
  EncodeOptions,
  EncodedRequest,
} from './warnings.js';
