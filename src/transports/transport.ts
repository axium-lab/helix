/**
 * The courier contract.
 *
 * A transport knows **where** a provider lives and **how** to identify itself to
 * it. It carries the envelope and does not read the letter: it has no idea whether
 * OpenAI or Gemini is inside the body.
 *
 * This is the axis v0.1 collapsed into `HelixProviderKind`, conflating three
 * things. Splitting it out is what makes `azure` stop being a provider: it is an
 * endpoint that speaks the `openai` dialect with its own auth and its own URL.
 *
 * Two invariants, the mirror image of a dialect's:
 *
 * 1. **This is the only place with network access.** Nothing else in the package
 *    calls `fetch`.
 * 2. **No knowledge of wire formats.** A transport never inspects a body. If it
 *    ever needs to, the responsibility is in the wrong place.
 */

import type {
  Capabilities,
  DialectName,
  WireRequest,
  WireResponse,
} from '../core/index.js';

export interface Transport {
  /**
   * Which wire format this endpoint speaks — the field that pairs a courier with
   * a translator. `AzureTransport` answers `'openai'`.
   */
  readonly dialect: DialectName;

  /** Readable without spending a request. */
  readonly capabilities: Capabilities;

  /**
   * Completes a dialect-built request so it can travel: absolute URL, auth
   * header, any provider-mandated query parameter, a refreshed token if needed.
   *
   * Async because some endpoints have to mint credentials — Gemini Enterprise
   * exchanges a service account for an OAuth token.
   *
   * **`send` and `sendStream` already call this.** It is public for inspection and
   * logging (seeing exactly what would go on the wire), not as a step callers are
   * expected to remember. That is a deliberate change from the earlier sketch,
   * where the caller composed `send(await prepare(wire))` — one more thing to
   * forget, for no benefit.
   */
  prepare(req: WireRequest): Promise<WireRequest>;

  /**
   * Performs the request and returns what came back.
   *
   * Does **not** throw on an HTTP error status: a 429 is a `WireResponse` with
   * `status: 429`, and turning it into a `HelixError` is the dialect's job, since
   * only the dialect can read the provider's error body. It *does* throw
   * `HelixError` when there is no response at all — DNS failure, refused
   * connection, timeout — because there is no `WireResponse` to return.
   */
  send(req: WireRequest): Promise<WireResponse>;

  /**
   * Performs the request and yields the response body in chunks as it arrives.
   *
   * Raw bytes, not parsed events: framing SSE is generic HTTP work and
   * interpreting each frame is dialect work, so the split falls here.
   *
   * Throws `HelixError` if the response opens with an error status, because there
   * is no stream to hand back in that case.
   */
  sendStream(req: WireRequest): AsyncIterable<Uint8Array>;
}
