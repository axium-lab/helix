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

import { HelixError } from '../../core/index.js';
import type {
  DecodedRequest,
  EncodeOptions,
  EncodedRequest,
  HelixEvent,
  HelixResponse,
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
 * Guard for the operations whose responses are not modelled yet.
 *
 * `decodeResponse` is typed to return a `HelixResponse`, which a model list is
 * not. Rather than widen that return type with a shape we have not designed, the
 * unsupported operations fail loudly. See the note at the bottom of this file.
 */
function requireGeneration(op: DecodedRequest): void {
  if (op.operation !== 'responses.create') {
    throw new HelixError({
      category: 'server_error',
      message: `Response translation for '${op.operation}' is not implemented yet; only 'responses.create' is supported.`,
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

    if (match.operation === 'models.list') {
      return { operation: 'models.list', source };
    }
    if (match.operation === 'models.get') {
      return { operation: 'models.get', model: match.model, source };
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

  decodeResponse(res: WireResponse, op: DecodedRequest): HelixResponse {
    // An error response cannot become a HelixResponse, so it becomes a throw.
    if (res.status >= 400) throw decodeError(res);
    requireGeneration(op);

    return isResponsesSurface(op.source.surface)
      ? decodeResponsesResponse(res)
      : decodeChatResponse(res);
  },

  encodeResponse(res: HelixResponse, op: DecodedRequest): WireResponse {
    requireGeneration(op);

    // The surface the *client* used, not the one we called upstream — this is the
    // whole reason `source` travels with the request.
    return isResponsesSurface(op.source.surface)
      ? encodeResponsesResponse(res)
      : encodeChatResponse(res);
  },

  // eslint-disable-next-line require-yield
  async *decodeStream(): AsyncIterable<HelixEvent> {
    throw new HelixError({
      category: 'server_error',
      message: 'Streaming is not implemented for the openai dialect yet.',
      provider: PROVIDER,
    });
  },

  // eslint-disable-next-line require-yield
  async *encodeStream(): AsyncIterable<Uint8Array> {
    throw new HelixError({
      category: 'server_error',
      message: 'Streaming is not implemented for the openai dialect yet.',
      provider: PROVIDER,
    });
  },

  encodeError,
};

/**
 * ── Known gaps, deliberately loud rather than silent ──
 *
 * 1. **`models.*` responses.** `decodeRequest` and `encodeRequest` handle them
 *    (a router needs that), but `decodeResponse` returns `HelixResponse`, and a
 *    model list is not one. Modelling it properly needs a `DecodedResponse` union
 *    mirroring `DecodedRequest`, which is a `core/` change — deferred to the
 *    resources phase along with `model.ts` and `file.ts`.
 *
 * 2. **Streaming.** Throws rather than yielding nothing, so a caller finds out
 *    instead of receiving a silently empty stream.
 *
 * 3. **No explicit target surface.** `encodeRequest` infers it from the source.
 *    There is no way to say "translate this Gemini request to `/responses`
 *    specifically"; that would want a field on `EncodeOptions`.
 */
