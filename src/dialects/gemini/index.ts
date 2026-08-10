/**
 * The Gemini dialect.
 *
 * Serves **two** surfaces, like OpenAI's, so this file dispatches:
 *
 * - `gemini.generate` — `POST /v1beta/models/{model}:generateContent`, with the
 *   wrinkle that the model and the streaming flag live in the **URI** rather than
 *   the body. This file is where those two travel between the route and the IR.
 * - `gemini.interactions` — `POST /v1beta/interactions`, Google's recommended
 *   surface, which puts both back in the body and adds a stored resource with
 *   `get`, `cancel` and `delete`.
 *
 * `gemini.generate` stays the default. Interactions is opt-in through
 * `EncodeOptions.surface`, so every existing caller keeps the behaviour it has.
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
import {
  decodeInteractionsBody,
  encodeInteractionsBody,
} from './request.interactions.js';
import {
  decodeInteractionsResponse,
  encodeInteractionsResponse,
  decodeInteractionsDelete,
  encodeInteractionsDelete,
} from './response.interactions.js';
import { decodeInteractionsStream } from './stream.interactions.js';
import { encodeInteractionsStream } from './stream.encode.interactions.js';
import { PROVIDER } from './shared.js';

/**
 * `as const`, not `: WireSurface` — the literal type is what lets
 * `match.surface === INTERACTIONS` narrow the `RouteMatch` union, since the wider
 * annotation would make the comparison prove nothing to the compiler.
 */
const INTERACTIONS = 'gemini.interactions' as const;

type GeminiSurface = 'gemini.generate' | 'gemini.interactions';

/**
 * Which surface to emit on.
 *
 * `gemini.generate` stays the default: it is what every existing caller of this
 * dialect already gets, and changing that would silently move traffic to a
 * different API. Interactions is reached either by asking for it explicitly
 * (`opts.surface`) or by having arrived on it, which is what keeps a same-surface
 * round trip exact.
 *
 * A surface belonging to another dialect falls through to the default rather than
 * erroring, so one `EncodeOptions` can be shared across a fan-out to several
 * providers.
 */
function targetSurface(
  source: WireSurface,
  opts?: EncodeOptions,
): GeminiSurface {
  if (opts?.surface === INTERACTIONS) return 'gemini.interactions';
  if (opts?.surface === 'gemini.generate') return 'gemini.generate';
  return source === INTERACTIONS ? 'gemini.interactions' : 'gemini.generate';
}

function isInteractions(surface: WireSurface): boolean {
  return surface === INTERACTIONS;
}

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

/**
 * The lifecycle verbs exist only on Interactions.
 *
 * Reached when a caller asks for `responses.get` while pointed at
 * `generateContent`, which is a real mistake worth naming rather than a 404 from
 * a URL that was never built.
 */
function requireInteractions(op: DecodedRequest, opts?: EncodeOptions): void {
  if (targetSurface(op.source.surface, opts) === 'gemini.interactions') return;
  throw new HelixError({
    category: 'invalid_request',
    message: `'${op.operation}' needs a stored response; it exists on the Interactions API only. Set encodeOptions.surface to 'gemini.interactions'.`,
    provider: PROVIDER,
  });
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
      case 'responses.get':
      case 'responses.cancel':
      case 'responses.delete':
        return {
          operation: match.operation,
          responseId: match.responseId,
          source,
        };
      default:
        break;
    }

    if (match.surface === INTERACTIONS) {
      // Everything the route used to carry is back in the body on this surface.
      const decoded = decodeInteractionsBody(req.body);
      return {
        operation: 'responses.create',
        stream: decoded.stream,
        request: decoded.request,
        source,
      };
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

    if (
      op.operation === 'responses.get' ||
      op.operation === 'responses.cancel' ||
      op.operation === 'responses.delete'
    ) {
      requireInteractions(op, opts);
      return {
        wire: routeFor({
          operation: op.operation,
          surface: 'gemini.interactions',
          responseId: op.responseId,
        }),
        warnings: [],
      };
    }

    // Everything past the model routes must be a generation request.
    requireGeneration(op);

    if (targetSurface(op.source.surface, opts) === 'gemini.interactions') {
      const { body, warnings } = encodeInteractionsBody(
        op.request,
        op.stream,
        opts,
      );
      return {
        wire: {
          ...routeFor({
            operation: 'responses.create',
            surface: 'gemini.interactions',
          }),
          headers: { 'content-type': 'application/json' },
          body,
        },
        warnings,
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
      case 'responses.get':
      case 'responses.cancel':
        // Cancelling returns the interaction in its `cancelled` state, not an
        // acknowledgement, so both read the same body. No requested model to fall
        // back on here — the payload always names its own.
        return {
          operation: op.operation,
          response: decodeInteractionsResponse(res, ''),
        };
      case 'responses.delete':
        return {
          operation: 'responses.delete',
          deleted: decodeInteractionsDelete(op.responseId),
        };
      default: {
        requireGeneration(op);
        // Passed through because a Gemini response may omit `modelVersion`, and
        // the body carries no other trace of which model answered.
        return {
          operation: 'responses.create',
          response: isInteractions(op.source.surface)
            ? decodeInteractionsResponse(res, op.request.model)
            : decodeGenerateResponse(res, op.request.model),
        };
      }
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
        return encodeFileDelete();
      case 'responses.get':
      case 'responses.cancel':
        return encodeInteractionsResponse(res.response);
      case 'responses.delete':
        return encodeInteractionsDelete();
      default: {
        const { response } = expectOperation(res, 'responses.create', PROVIDER);
        // The surface the *client* used, not the one called upstream — a proxy
        // must answer in the shape it was asked in.
        return isInteractions(op.source.surface)
          ? encodeInteractionsResponse(response)
          : encodeGenerateResponse(response);
      }
    }
  },

  decodeStream(
    chunks: AsyncIterable<Uint8Array>,
    op: DecodedRequest,
  ): AsyncIterable<HelixEvent> {
    return isInteractions(op.source.surface)
      ? decodeInteractionsStream(chunks, op)
      : decodeGenerateStream(chunks, op);
  },

  encodeStream(
    events: AsyncIterable<HelixEvent>,
    op: DecodedRequest,
  ): AsyncIterable<Uint8Array> {
    // The surface the client came in on, not the one called upstream.
    return isInteractions(op.source.surface)
      ? encodeInteractionsStream(events)
      : encodeGenerateStream(events);
  },

  encodeError,
};

/**
 * ── Known gaps ──
 *
 * All of these are on the Interactions surface; `gemini.generate` is complete.
 *
 * 1. **Agent interactions are refused, not downgraded.** `agent`, `agent_config`
 *    and `max_total_tokens` (the `deep-research-*` and `antigravity-*` runs) have
 *    no IR representation, so `decodeRequest` throws `invalid_request` rather than
 *    quietly running the request as a plain model call.
 *
 * 2. **Native tools do not translate.** `google_search`, `code_execution`,
 *    `url_context`, `file_search`, `google_maps` and `mcp_server` survive a
 *    same-surface round trip through `passthrough`, but `HelixTool` only has a
 *    `function` arm, so translating to OpenAI or Anthropic drops the capability
 *    with a warning. Fixing it properly means widening the IR.
 *
 * 3. **Reasoning in the *input* is parked, not modelled.** `InputContentPart` has
 *    no reasoning arm, so a replayed `thought` step — and the `signature` the
 *    backend validates — rides in `passthrough` under a private key and is
 *    reinserted by index. Exact for a same-surface round trip, best effort
 *    otherwise. The same gap affects OpenAI's `/v1/responses` reasoning items, so
 *    it belongs to the IR rather than to this dialect.
 *
 * 4. **`thought_signature` stream deltas are dropped.** A signature is not text,
 *    and `HelixDelta` has only text-shaped arms, so appending it to the reasoning
 *    block would corrupt it. It survives on the non-streaming path.
 *
 * 5. **Multimodal output config is passthrough only.** `response_modalities`,
 *    `speech_config`, `image_config`, `video_config`, `transcription_config`,
 *    `webhook_config`, `environment`, `service_tier` and `labels` are forwarded
 *    verbatim and understood by nothing.
 *
 * 6. **`last_event_id` resume is not exposed.** `GET /interactions/{id}` can
 *    resume a stream from an event id; `responses.get` has nowhere to put one, so
 *    only the non-streaming fetch is reachable.
 */
