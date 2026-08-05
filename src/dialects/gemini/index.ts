/**
 * The Gemini dialect.
 *
 * Simpler to assemble than OpenAI's — one surface, so no dispatch — but with a
 * wrinkle OpenAI does not have: **the model and the streaming flag live in the
 * URI, not the body**. So this file is where those two travel between the route
 * and the IR, in both directions.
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
} from '../../core/index.js';
import type { Dialect } from '../dialect.js';

import { matchRoute, routeFor } from './routes.js';
import { decodeGenerateBody, encodeGenerateBody } from './request.js';
import {
  decodeGenerateResponse,
  encodeGenerateResponse,
} from './response.js';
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
import { decodeGenerateStream } from './stream.js';
import { encodeGenerateStream } from './stream.encode.js';
import { PROVIDER } from './shared.js';

/**
 * `asserts` rather than `void`, so the compiler narrows `op` afterwards — see the
 * same guard in the OpenAI dialect.
 */
function requireGeneration(
  op: DecodedRequest,
): asserts op is DecodedRequest & { operation: 'responses.create' } {
  if (op.operation !== 'responses.create') {
    throw new HelixError({
      category: 'server_error',
      message: `'${op.operation}' is not implemented yet in the gemini dialect.`,
      provider: PROVIDER,
    });
  }
}

export const geminiDialect: Dialect = {
  name: 'gemini',
  defaultSurface: 'gemini.generate',

  decodeRequest(req: WireRequest): DecodedRequest {
    const match = matchRoute(req.method, req.path);
    if (!match) {
      throw new HelixError({
        category: 'not_found',
        message: `Unknown request URL: ${req.method} ${req.path}`,
        provider: PROVIDER,
      });
    }

    const source = { dialect: 'gemini', surface: match.surface } as const;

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

    return {
      operation: 'responses.create',
      // Both come from the path: `:streamGenerateContent` rather than a body flag,
      // and the model as a URI segment.
      stream: match.stream,
      request: decodeGenerateBody(req.body, match.model),
      source,
    };
  },

  encodeRequest(op: DecodedRequest, opts?: EncodeOptions): EncodedRequest {
    if (op.operation === 'models.list') {
      return {
        wire: routeFor({ operation: 'models.list', surface: 'gemini.models' }),
        warnings: [],
      };
    }
    if (op.operation === 'models.get') {
      return {
        wire: routeFor({
          operation: 'models.get',
          surface: 'gemini.models',
          model: op.model,
        }),
        warnings: [],
      };
    }

    if (op.operation === 'files.create') {
      const { body, warnings } = encodeUploadBody(op.file, opts);
      return {
        wire: {
          ...routeFor({ operation: 'files.create', surface: 'gemini.files' }),
          body,
        },
        warnings,
      };
    }
    if (op.operation === 'files.list') {
      return {
        wire: routeFor({ operation: 'files.list', surface: 'gemini.files' }),
        warnings: [],
      };
    }
    if (op.operation === 'files.get' || op.operation === 'files.delete') {
      return {
        wire: routeFor({
          operation: op.operation,
          surface: 'gemini.files',
          fileId: op.fileId,
        }),
        warnings: [],
      };
    }

    // Everything past the model routes must be a generation request.
    requireGeneration(op);

    const { body, warnings } = encodeGenerateBody(op.request, opts);
    // The model leaves the body and becomes part of the path.
    const route = routeFor({
      operation: 'responses.create',
      surface: 'gemini.generate',
      model: op.request.model,
      stream: op.stream,
    });

    return {
      wire: {
        ...route,
        headers: { 'content-type': 'application/json' },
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
        // Gemini answers with an empty body, so the id comes from the request —
        // the only place it exists.
        return {
          operation: 'files.delete',
          deleted: decodeFileDelete(op.fileId),
        };
      default: {
        requireGeneration(op);
        // Passed through because a Gemini response may omit `modelVersion`, and
        // the body carries no other trace of which model answered.
        return {
          operation: 'responses.create',
          response: decodeGenerateResponse(res, op.request.model),
        };
      }
    }
  },

  encodeResponse(res: DecodedResponse, _op: DecodedRequest): WireResponse {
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
        return encodeFileDelete();
      default: {
        const { response } = expectOperation(res, 'responses.create', PROVIDER);
        return encodeGenerateResponse(response);
      }
    }
  },

  decodeStream(
    chunks: AsyncIterable<Uint8Array>,
    op: DecodedRequest,
  ): AsyncIterable<HelixEvent> {
    return decodeGenerateStream(chunks, op);
  },

  encodeStream(events: AsyncIterable<HelixEvent>): AsyncIterable<Uint8Array> {
    return encodeGenerateStream(events);
  },

  encodeError,
};

/**
 * ── Known gaps, same as the OpenAI dialect ──
 *
 * 1. **`models.*` responses** are routed but not mapped. The contract allows it now;
 *    what is missing is turning `{ name, displayName, inputTokenLimit }` into
 *    `ModelInfo`.
 * 2. **`files.*`** has no routes yet.
 * 3. **Streaming** throws rather than yielding nothing. Note that Gemini's
 *    streaming has a wrinkle of its own already handled in `routes.ts`: without
 *    `?alt=sse` the endpoint returns one JSON array instead of a stream.
 */
