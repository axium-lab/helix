/**
 * The Anthropic dialect.
 *
 * One wire format with two surfaces for generation. `POST /v1/messages` is the
 * default and what every existing caller gets; `anthropic.vertex` is the same
 * request as Claude on Vertex AI addresses it — model in the URL, version in the
 * body, streaming by verb — and is opt-in through `EncodeOptions.surface`, so
 * nothing moves for anyone who does not ask. The delta lives in `vertex.ts`;
 * this file only dispatches on it, the way the Gemini dialect does for
 * Interactions.
 *
 * The `anthropic-version` header is written by the dialect because it changes
 * what the request *means* (which parameters exist), and a transport may
 * override it per endpoint. On the Vertex surface it is a body field instead.
 *
 * The same translator reaches four endpoints: Anthropic's own API, Claude in
 * Microsoft Foundry, Claude on Vertex AI and Claude on Bedrock. The first three
 * have a transport.
 */

import { HelixError, expectOperation } from '../../core/index.js';
import type {
  DecodedRequest,
  DecodedResponse,
  EncodeOptions,
  EncodedRequest,
  HelixEvent,
  WireRequest,
  WireResponse,
  WireSurface,
} from '../../core/index.js';
import type { Dialect } from '../dialect.js';

import { matchRoute, routeFor } from './routes.js';
import { decodeMessagesBody, encodeMessagesBody } from './request.js';
import { decodeMessagesResponse, encodeMessagesResponse } from './response.js';
import { decodeError, encodeError } from './error.js';
import {
  decodeModelList,
  decodeModelGet,
  encodeModelList,
  encodeModelGet,
} from './models.js';
import {
  decodeFileObject,
  decodeFileList,
  decodeFileDelete,
  decodeUploadBody,
  encodeUploadBody,
  encodeFileObject,
  encodeFileList,
  encodeFileDelete,
} from './files.js';
import { decodeMessagesStream } from './stream.js';
import { encodeMessagesStream } from './stream.encode.js';
import { DEFAULT_API_VERSION, PROVIDER, VERSION_HEADER } from './shared.js';
import { VERTEX_SURFACE, fromVertexBody, toVertexBody } from './vertex.js';

/** Every outbound request carries the version; JSON ones add the content type. */
const VERSION_HEADERS = { [VERSION_HEADER]: DEFAULT_API_VERSION };
const JSON_HEADERS = { ...VERSION_HEADERS, 'content-type': 'application/json' };
/** The Vertex surface carries its version in the body, so no header. */
const VERTEX_HEADERS = { 'content-type': 'application/json' };

type GenerationSurface = 'anthropic.messages' | 'anthropic.vertex';

/**
 * Which generation surface to emit on.
 *
 * `anthropic.messages` stays the default: it is what every existing caller gets,
 * and changing that would silently move traffic to a URL layout only one
 * endpoint serves. Vertex is reached either by asking for it (`opts.surface`) or
 * by having arrived on it, which keeps a same-surface round trip exact.
 *
 * A surface belonging to another dialect falls through to the default rather
 * than erroring, so one `EncodeOptions` can be shared across a fan-out.
 */
function targetSurface(source: WireSurface, opts?: EncodeOptions): GenerationSurface {
  if (opts?.surface === VERTEX_SURFACE) return 'anthropic.vertex';
  if (opts?.surface === 'anthropic.messages') return 'anthropic.messages';
  return source === VERTEX_SURFACE ? 'anthropic.vertex' : 'anthropic.messages';
}

function requireGeneration(
  op: DecodedRequest,
): asserts op is DecodedRequest & { operation: 'responses.create' } {
  if (op.operation !== 'responses.create') {
    throw new HelixError({
      category: 'server_error',
      message: `'${op.operation}' is not implemented in the anthropic dialect.`,
      provider: PROVIDER,
    });
  }
}

/**
 * The lifecycle verbs need a stored response, and this wire has none: the
 * Messages API answers and forgets. Named as the caller's mistake
 * (`invalid_request`) rather than ours, the same way the Gemini dialect answers
 * when pointed at `generateContent` — `capabilities.responseState` says so
 * without spending a request.
 */
function rejectStoredResponse(op: DecodedRequest): never {
  throw new HelixError({
    category: 'invalid_request',
    message: `'${op.operation}' needs a stored response; the Anthropic Messages API does not store any.`,
    provider: PROVIDER,
  });
}

export const anthropicDialect: Dialect = {
  name: 'anthropic',
  defaultSurface: 'anthropic.messages',

  decodeRequest(req: WireRequest): DecodedRequest {
    const match = matchRoute(req.method, req.path);
    if (!match) {
      throw new HelixError({
        category: 'not_found',
        message: `Unknown request URL: ${req.method} ${req.path}`,
        provider: PROVIDER,
      });
    }

    const source = { dialect: 'anthropic', surface: match.surface } as const;

    switch (match.operation) {
      case 'models.list':
        return { operation: 'models.list', source };
      case 'models.get':
        return { operation: 'models.get', model: match.model, source };
      case 'files.list':
        return { operation: 'files.list', source };
      case 'files.get':
        return { operation: 'files.get', fileId: match.fileId, source };
      case 'files.delete':
        return { operation: 'files.delete', fileId: match.fileId, source };
      case 'files.create':
        return { operation: 'files.create', file: decodeUploadBody(req.body), source };
      default:
        break;
    }

    if (match.surface === VERTEX_SURFACE) {
      // The model and the streaming flag came from the path, not the body.
      const decoded = decodeMessagesBody(fromVertexBody(req.body, match.model));
      return {
        operation: 'responses.create',
        stream: match.stream,
        request: decoded.request,
        source,
      };
    }

    const decoded = decodeMessagesBody(req.body);
    return {
      operation: 'responses.create',
      stream: decoded.stream,
      request: decoded.request,
      source,
    };
  },

  encodeRequest(op: DecodedRequest, opts?: EncodeOptions): EncodedRequest {
    if (op.operation === 'models.list') {
      return {
        wire: {
          ...routeFor({ operation: 'models.list', surface: 'anthropic.models' }),
          headers: VERSION_HEADERS,
        },
        warnings: [],
      };
    }
    if (op.operation === 'models.get') {
      return {
        wire: {
          ...routeFor({ operation: 'models.get', surface: 'anthropic.models', model: op.model }),
          headers: VERSION_HEADERS,
        },
        warnings: [],
      };
    }

    if (op.operation === 'files.create') {
      const { body, warnings } = encodeUploadBody(op.file, opts);
      return {
        wire: {
          ...routeFor({ operation: 'files.create', surface: 'anthropic.files' }),
          // No content-type: the transport sets it with the boundary when it builds
          // the FormData, and a stale one would break the upload.
          headers: VERSION_HEADERS,
          body,
        },
        warnings,
      };
    }
    if (op.operation === 'files.list') {
      return {
        wire: {
          ...routeFor({ operation: 'files.list', surface: 'anthropic.files' }),
          headers: VERSION_HEADERS,
        },
        warnings: [],
      };
    }
    if (op.operation === 'files.get' || op.operation === 'files.delete') {
      return {
        wire: {
          ...routeFor({ operation: op.operation, surface: 'anthropic.files', fileId: op.fileId }),
          headers: VERSION_HEADERS,
        },
        warnings: [],
      };
    }

    if (
      op.operation === 'responses.get' ||
      op.operation === 'responses.cancel' ||
      op.operation === 'responses.delete'
    ) {
      rejectStoredResponse(op);
    }

    requireGeneration(op);

    const { body, warnings } = encodeMessagesBody(
      op.request,
      op.stream,
      op.source.dialect === 'anthropic',
      opts,
    );

    if (targetSurface(op.source.surface, opts) === 'anthropic.vertex') {
      return {
        wire: {
          ...routeFor({
            operation: 'responses.create',
            surface: 'anthropic.vertex',
            model: op.request.model,
            stream: op.stream,
          }),
          headers: VERTEX_HEADERS,
          body: toVertexBody(body),
        },
        warnings,
      };
    }

    return {
      wire: {
        ...routeFor({ operation: 'responses.create', surface: 'anthropic.messages' }),
        headers: JSON_HEADERS,
        body,
      },
      warnings,
    };
  },

  decodeResponse(res: WireResponse, op: DecodedRequest): DecodedResponse {
    if (res.status >= 400) throw decodeError(res);

    switch (op.operation) {
      case 'models.list':
        return { operation: 'models.list', models: decodeModelList(res) };
      case 'models.get':
        return { operation: 'models.get', model: decodeModelGet(res) };
      case 'files.create':
        return { operation: 'files.create', file: decodeFileObject(res) };
      case 'files.get':
        return { operation: 'files.get', file: decodeFileObject(res) };
      case 'files.list':
        return { operation: 'files.list', files: decodeFileList(res) };
      case 'files.delete':
        return { operation: 'files.delete', deleted: decodeFileDelete(res) };
      case 'responses.get':
      case 'responses.cancel':
      case 'responses.delete':
        return rejectStoredResponse(op);
      default:
        requireGeneration(op);
        return {
          operation: 'responses.create',
          response: decodeMessagesResponse(res, op.request.model),
        };
    }
  },

  encodeResponse(res: DecodedResponse): WireResponse {
    switch (res.operation) {
      case 'models.list':
        return encodeModelList(res.models);
      case 'models.get':
        return encodeModelGet(res.model);
      case 'files.create':
      case 'files.get':
        return encodeFileObject(res.file);
      case 'files.list':
        return encodeFileList(res.files);
      case 'files.delete':
        return encodeFileDelete(res.deleted);
      case 'responses.get':
      case 'responses.cancel':
        // Reachable only from another dialect's stored response; the shape is
        // the same message, so it is written as one.
        return encodeMessagesResponse(res.response);
      case 'responses.delete':
        return { status: 200, headers: { 'content-type': 'application/json' }, body: res.deleted };
      default: {
        const { response } = expectOperation(res, 'responses.create', PROVIDER);
        return encodeMessagesResponse(response);
      }
    }
  },

  decodeStream(
    chunks: AsyncIterable<Uint8Array>,
    op: DecodedRequest,
  ): AsyncIterable<HelixEvent> {
    return decodeMessagesStream(chunks, op);
  },

  encodeStream(events: AsyncIterable<HelixEvent>): AsyncIterable<Uint8Array> {
    return encodeMessagesStream(events);
  },

  encodeError,
};

/**
 * ── Known gaps, deliberately loud rather than silent ──
 *
 * 1. **Server and Anthropic-defined tools do not translate.** `HelixTool` has a
 *    `function` arm only, so `web_search_20260209`, `bash_20250124`,
 *    `code_execution_*`, `computer_toolset_*` and the like are dropped by
 *    `decodeRequest` — and, unlike Gemini's native tools, they do **not** survive
 *    a same-dialect round trip, because `tools` is a mapped field and cannot
 *    also be passthrough. Fixing it properly means widening the IR.
 *
 * 2. **Server tool result blocks are not content.** `server_tool_use`,
 *    `web_search_tool_result`, `*_code_execution_tool_result`,
 *    `container_upload` and citations have no `OutputContentPart` arm. They stay
 *    in `metadata.raw` on the non-streaming path and are skipped on the stream.
 *
 * 3. **`pause_turn` has no finish reason.** It decodes as `end_turn` with
 *    `status: "incomplete"`; a caller that wants to resume the turn reads
 *    `metadata.raw.stop_reason`.
 *
 * 4. **A streamed thinking signature reaches `response.done` only.** It arrives
 *    as `signature_delta`, which is not text and so not a `HelixDelta`; the
 *    dialect stitches it onto the assembled response, but the intermediate events
 *    — and therefore a re-encoded stream — do not carry it. The same gap as
 *    Gemini's `thought_signature`.
 *
 * 5. **Per-block `cache_control` is dropped on the way in.** The IR has no place
 *    on a content part for it. Top-level `cache_control` rides through
 *    `passthrough` untouched.
 *
 * 6. **`anthropic-beta` is not read from an inbound request.** `DecodedRequest`
 *    carries no headers, so a proxy that must forward a client's beta flags
 *    merges them onto the outbound `wire.headers` itself, or configures them on
 *    `AnthropicTransport`.
 */
