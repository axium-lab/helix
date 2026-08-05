/**
 * The translator contract.
 *
 * A dialect speaks exactly one wire format and converts it to and from the IR in
 * both directions. Three invariants define it, and they are what make the whole
 * design work:
 *
 * 1. **No network.** No `fetch`, no URLs, no credentials. A dialect produces a
 *    `WireRequest` and never learns where it goes.
 * 2. **Pure and synchronous.** Every non-streaming method is a function of its
 *    arguments alone: same input, same output, no clock, no randomness, no I/O.
 *    This is why the unit suite runs against files in milliseconds with no
 *    credentials, and why it is the bulk of the tests.
 * 3. **No knowledge of other dialects.** Gemini's translator never learns that
 *    OpenAI exists. Every pair of dialects composes through the IR, which is what
 *    turns N×M translators into N+M.
 *
 * A dialect is a plain object, not a class: there is no state to hold and nothing
 * to configure.
 */

import type {
  DecodedRequest,
  DecodedResponse,
  DialectName,
  EncodeOptions,
  EncodedRequest,
  HelixError,
  HelixEvent,
  WireRequest,
  WireResponse,
  WireSurface,
} from '../core/index.js';

export interface Dialect {
  readonly name: DialectName;

  /**
   * The surface to use when nobody specified one.
   *
   * Needed by the SDK: `helix.responses.create()` builds a `DecodedRequest` from
   * scratch rather than decoding some client's wire format, so there is no source
   * surface to carry over — but `encodeRequest` needs one to choose a route.
   *
   * `openai.chat` for OpenAI, because it is what the whole compatible ecosystem
   * implements; `gemini.generate` for Gemini, which has only one.
   */
  readonly defaultSurface: WireSurface;

  /**
   * Raw HTTP request → IR.
   *
   * Two jobs: recognise the operation from `path` (the only place that
   * information exists on the wire) and translate the body. Records the source
   * surface in `DecodedRequest.source` so a reply can be written in the shape the
   * caller expects.
   *
   * **Throws `HelixError`** rather than returning a result type: `not_found` for a
   * path this dialect does not serve, `invalid_request` for a malformed body. A
   * proxy catches it and feeds it straight to `encodeError`, so the failure path
   * reuses the same pieces as the success path.
   */
  decodeRequest(req: WireRequest): DecodedRequest;

  /**
   * IR → raw HTTP request.
   *
   * Returns a **complete** `WireRequest` — method, path, query, headers, body —
   * not just a body. That is what lets Gemini put the model in the URI and OpenAI
   * put it in the body, each dialect choosing its own HTTP shape, with the
   * transport only prefixing a base URL and adding auth.
   *
   * Returns warnings alongside it, because encoding is where fidelity is lost:
   * this is the moment a parameter the target cannot express gets dropped, and
   * the only unacceptable outcome is doing it silently.
   */
  encodeRequest(op: DecodedRequest, opts?: EncodeOptions): EncodedRequest;

  /**
   * Raw HTTP response → IR.
   *
   * Takes `op` because a response often cannot be read without knowing the
   * request: which model was asked for, whether a schema was requested, and —
   * for Gemini — whether a `STOP` finish reason with a `functionCall` part means
   * tool use.
   *
   * Returns a `DecodedResponse` rather than a `HelixResponse`, because a model list
   * is not one. The arm is always the same operation as `op`, so a caller that
   * knows what it asked for can narrow with `expectOperation`.
   *
   * **Throws `HelixError`** when the response carries an error status: there is no
   * successful result to return, and only a dialect can read its provider's error
   * body.
   */
  decodeResponse(res: WireResponse, op: DecodedRequest): DecodedResponse;

  /**
   * IR → raw HTTP response.
   *
   * Takes `op` to read `op.source.surface`: a client that came in on
   * `/v1/chat/completions` must get a `chat.completion` object back, not a
   * `response` object, or its SDK will not recognise the reply.
   */
  encodeResponse(res: DecodedResponse, op: DecodedRequest): WireResponse;

  /**
   * Streaming bytes → IR events.
   *
   * Takes `op` for the same reason `decodeResponse` does, plus one specific to
   * streams: the chunks alone do not always carry the model or the response id,
   * so `response.start` cannot be built without the request.
   */
  decodeStream(
    chunks: AsyncIterable<Uint8Array>,
    op: DecodedRequest,
  ): AsyncIterable<HelixEvent>;

  /**
   * IR events → streaming bytes.
   *
   * Takes `op` because **the streaming format differs per surface, not just per
   * dialect**: `/v1/chat/completions` streams `chat.completion.chunk` objects
   * with `choices[].delta`, while `/v1/responses` streams typed SSE events with
   * their own names. Same dialect, same IR, two encodings.
   */
  encodeStream(
    events: AsyncIterable<HelixEvent>,
    op: DecodedRequest,
  ): AsyncIterable<Uint8Array>;

  /**
   * A failure → raw HTTP response, in this dialect's error shape.
   *
   * Exists because a proxy that translates successes but returns foreign-shaped
   * errors breaks client SDKs, which `catch` on concrete shapes. The status comes
   * from `err.httpStatus`, which is always a number.
   *
   * Only for errors that end a request. A failure part-way through a stream is a
   * `HelixEvent` of type `error`, encoded by `encodeStream`.
   */
  encodeError(err: HelixError): WireResponse;
}
