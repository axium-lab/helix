/**
 * What a resource needs from the `Helix` instance that owns it.
 *
 * Passed in rather than reached for, so `Responses` can be constructed and tested
 * with a fake context and no `Helix` at all.
 */

import type {
  DecodedOperation,
  DecodedRequest,
  DecodedResponse,
  EncodeOptions,
  HelixEvent,
  HelixWarning,
  WireRequest,
  WireResponse,
} from '../core/index.js';
import type { Dialect } from '../dialects/index.js';
import type { Transport } from '../transports/index.js';

export interface ResourceContext {
  readonly dialect: Dialect;
  readonly transport: Transport;

  /** Wraps an operation so anything thrown comes out as a `HelixError`. */
  guard<T>(fn: () => Promise<T>): Promise<T>;

  /**
   * Builds a `DecodedRequest` whose source is this instance's own dialect.
   *
   * Takes `DecodedOperation` rather than `Omit<DecodedRequest, 'source'>`: `Omit`
   * does not distribute over a union, so it would collapse the arms and lose
   * `stream` and `request` entirely. `DecodedOperation` is exactly the union
   * without the source, which is why `core/` defines it separately.
   */
  operation(op: DecodedOperation): DecodedRequest;

  /** Encodes, reporting any warnings through the configured callback. */
  encode(op: DecodedRequest): WireRequest;

  send(wire: WireRequest): Promise<WireResponse>;
  decode(res: WireResponse, op: DecodedRequest): DecodedResponse;
  stream(wire: WireRequest, op: DecodedRequest): AsyncIterable<HelixEvent>;
}

export interface ContextConfig {
  dialect: Dialect;
  transport: Transport;
  encodeOptions?: EncodeOptions;
  onWarning?: (warnings: HelixWarning[]) => void;
}
