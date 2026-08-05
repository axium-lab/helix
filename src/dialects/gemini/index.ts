/**
 * The Gemini dialect.
 *
 * Simpler to assemble than OpenAI's — one surface, so no dispatch — but with a
 * wrinkle OpenAI does not have: **the model and the streaming flag live in the
 * URI, not the body**. So this file is where those two travel between the route
 * and the IR, in both directions.
 */

import { HelixError } from '../../core/index.js';
import type {
  DecodedRequest,
  EncodeOptions,
  EncodedRequest,
  HelixEvent,
  HelixResponse,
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
import { PROVIDER } from './shared.js';

function requireGeneration(op: DecodedRequest): void {
  if (op.operation !== 'responses.create') {
    throw new HelixError({
      category: 'server_error',
      message: `Response translation for '${op.operation}' is not implemented yet; only 'responses.create' is supported.`,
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

    if (match.operation === 'models.list') {
      return { operation: 'models.list', source };
    }
    if (match.operation === 'models.get') {
      return { operation: 'models.get', model: match.model, source };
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

  decodeResponse(res: WireResponse, op: DecodedRequest): HelixResponse {
    if (res.status >= 400) throw decodeError(res);
    requireGeneration(op);

    // Passed through because a Gemini response may omit `modelVersion`, and the
    // body carries no other trace of which model answered.
    const model = op.operation === 'responses.create' ? op.request.model : '';
    return decodeGenerateResponse(res, model);
  },

  encodeResponse(res: HelixResponse, op: DecodedRequest): WireResponse {
    requireGeneration(op);
    return encodeGenerateResponse(res);
  },

  // eslint-disable-next-line require-yield
  async *decodeStream(): AsyncIterable<HelixEvent> {
    throw new HelixError({
      category: 'server_error',
      message: 'Streaming is not implemented for the gemini dialect yet.',
      provider: PROVIDER,
    });
  },

  // eslint-disable-next-line require-yield
  async *encodeStream(): AsyncIterable<Uint8Array> {
    throw new HelixError({
      category: 'server_error',
      message: 'Streaming is not implemented for the gemini dialect yet.',
      provider: PROVIDER,
    });
  },

  encodeError,
};

/**
 * ── Known gaps, same as the OpenAI dialect ──
 *
 * 1. **`models.*` responses** need a `DecodedResponse` union in `core/`; deferred
 *    to the resources phase.
 * 2. **Streaming** throws rather than yielding nothing. Note that Gemini's
 *    streaming has a wrinkle of its own already handled in `routes.ts`: without
 *    `?alt=sse` the endpoint returns one JSON array instead of a stream.
 */
