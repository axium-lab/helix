/**
 * The OpenAI dialect.
 *
 * Assembles the pieces into the `Dialect` contract and does one job of its own:
 * **dispatch by surface**. OpenAI serves two non-interchangeable shapes for the
 * same operation, so every method has to pick which one applies.
 *
 * The rule for the outbound direction, which is subtler than it looks: when the
 * request originated on OpenAI, its own surface is reused so a round trip is
 * exact; when it came from another dialect, it goes out on `chat/completions`,
 * because that is what the whole OpenAI-compatible ecosystem implements.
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
import { decodeChatBody, encodeChatBody } from './request.chat.js';
import {
  decodeResponsesBody,
  encodeResponsesBody,
} from './request.responses.js';
import { decodeChatResponse, encodeChatResponse } from './response.chat.js';
import {
  decodeResponsesResponse,
  encodeResponsesResponse,
} from './response.responses.js';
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
import { decodeChatStream, decodeResponsesStream } from './stream.js';
import {
  encodeChatStream,
  encodeResponsesStream,
} from './stream.encode.js';
import { PROVIDER } from './shared.js';

type OpenAISurface = 'openai.chat' | 'openai.responses';

/**
 * Which surface to emit on.
 *
 * `openai.chat` is the default because it is the surface Groq, Ollama,
 * OpenRouter and every other OpenAI-compatible vendor implements; `/responses` is
 * still OpenAI-only. Preserving the original surface when the request came from
 * OpenAI is what keeps a same-dialect round trip byte-exact.
 */
function targetSurface(source: WireSurface): OpenAISurface {
  return source === 'openai.responses' ? 'openai.responses' : 'openai.chat';
}

function isResponsesSurface(surface: WireSurface): boolean {
  return surface === 'openai.responses';
}

/**
 * Guard for the operations that are not implemented yet.
 *
 * An `asserts` signature rather than a plain `void`: without it TypeScript keeps
 * `op` as the full union afterwards, and every access to `op.request` fails. The
 * guard already proves the narrowing at runtime, so this just tells the compiler.
 *
 * `models.*` requests are handled before this is reached — routing them is
 * useful to a proxy even while their responses are not translated. `files.*` is not
 * handled anywhere yet, so it lands here.
 */
function requireGeneration(
  op: DecodedRequest,
): asserts op is DecodedRequest & { operation: 'responses.create' } {
  if (op.operation !== 'responses.create') {
    throw new HelixError({
      category: 'server_error',
      message: `'${op.operation}' is not implemented yet in the openai dialect.`,
      provider: PROVIDER,
    });
  }
}

export const openaiDialect: Dialect = {
  name: 'openai',
  defaultSurface: 'openai.chat',

  decodeRequest(req: WireRequest): DecodedRequest {
    const match = matchRoute(req.method, req.path);
    if (!match) {
      throw new HelixError({
        category: 'not_found',
        message: `Unknown request URL: ${req.method} ${req.path}`,
        provider: PROVIDER,
      });
    }

    const source = { dialect: 'openai', surface: match.surface } as const;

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
        return {
          operation: 'files.create',
          file: decodeUploadBody(req.body),
          source,
        };
      default:
        break;
    }

    const decoded = isResponsesSurface(match.surface)
      ? decodeResponsesBody(req.body)
      : decodeChatBody(req.body);

    return {
      operation: 'responses.create',
      stream: decoded.stream,
      request: decoded.request,
      source,
    };
  },

  encodeRequest(op: DecodedRequest, opts?: EncodeOptions): EncodedRequest {
    const surface = targetSurface(op.source.surface);

    if (op.operation === 'models.list') {
      return {
        wire: routeFor({ operation: 'models.list', surface: 'openai.models' }),
        warnings: [],
      };
    }
    if (op.operation === 'models.get') {
      return {
        wire: routeFor({
          operation: 'models.get',
          surface: 'openai.models',
          model: op.model,
        }),
        warnings: [],
      };
    }

    if (op.operation === 'files.create') {
      return {
        wire: {
          ...routeFor({ operation: 'files.create', surface: 'openai.files' }),
          // No content-type: the transport sets it along with the boundary when it
          // builds the FormData, and a stale one would break the upload.
          body: encodeUploadBody(op.file),
        },
        warnings: [],
      };
    }
    if (op.operation === 'files.list') {
      return {
        wire: routeFor({ operation: 'files.list', surface: 'openai.files' }),
        warnings: [],
      };
    }
    if (op.operation === 'files.get' || op.operation === 'files.delete') {
      return {
        wire: routeFor({
          operation: op.operation,
          surface: 'openai.files',
          fileId: op.fileId,
        }),
        warnings: [],
      };
    }

    // Everything past the model routes must be a generation request.
    requireGeneration(op);

    const { body, warnings } = isResponsesSurface(surface)
      ? encodeResponsesBody(op.request, op.stream, opts)
      : encodeChatBody(op.request, op.stream, opts);

    const { method, path } = routeFor({ operation: 'responses.create', surface });

    return {
      wire: {
        method,
        path,
        headers: { 'content-type': 'application/json' },
        body,
      },
      warnings,
    };
  },

  decodeResponse(res: WireResponse, op: DecodedRequest): DecodedResponse {
    // An error response has no successful result to return, so it becomes a throw.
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
      default:
        requireGeneration(op);
        return {
          operation: 'responses.create',
          response: isResponsesSurface(op.source.surface)
            ? decodeResponsesResponse(res)
            : decodeChatResponse(res),
        };
    }
  },

  encodeResponse(res: DecodedResponse, op: DecodedRequest): WireResponse {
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
      default: {
        const { response } = expectOperation(res, 'responses.create', PROVIDER);
        // The surface the *client* used, not the one we called upstream — this is
        // the whole reason `source` travels with the request.
        return isResponsesSurface(op.source.surface)
          ? encodeResponsesResponse(response)
          : encodeChatResponse(response);
      }
    }
  },

  decodeStream(
    chunks: AsyncIterable<Uint8Array>,
    op: DecodedRequest,
  ): AsyncIterable<HelixEvent> {
    return isResponsesSurface(op.source.surface)
      ? decodeResponsesStream(chunks, op)
      : decodeChatStream(chunks, op);
  },

  encodeStream(
    events: AsyncIterable<HelixEvent>,
    op: DecodedRequest,
  ): AsyncIterable<Uint8Array> {
    // The surface the client came in on, not the one we called upstream.
    return isResponsesSurface(op.source.surface)
      ? encodeResponsesStream(events)
      : encodeChatStream(events);
  },

  encodeError,
};

/**
 * ── Known gaps, deliberately loud rather than silent ──
 *
 * 1. **`models.*` responses.** `decodeRequest` and `encodeRequest` handle the routes
 *    (a router needs that), but the response mapping is not written. The contract no
 *    longer blocks it — `DecodedResponse` has the arms — so this is now just
 *    per-dialect work against the captured fixtures.
 *
 * 2. **`files.*`** has no routes at all, so `decodeRequest` answers `not_found`.
 *
 * 3. **Streaming.** Throws rather than yielding nothing, so a caller finds out
 *    instead of receiving a silently empty stream.
 *
 * 4. **No explicit target surface.** `EncodeOptions.surface` now exists — the
 *    Gemini dialect reads it to choose between `generateContent` and Interactions
 *    — but this dialect still infers its surface from the source and ignores the
 *    field, so "translate this Gemini request to `/responses` specifically" is not
 *    yet expressible.
 *
 * 5. **`responses.get` / `.cancel` / `.delete` are not implemented**, even though
 *    `/v1/responses` serves all three. They fall through to `requireGeneration`
 *    and throw `server_error`. The IR arms exist (the Gemini dialect uses them),
 *    so this is per-dialect work against captured fixtures, not a contract change.
 */
