/**
 * The receptionist.
 *
 * What you use when writing an ordinary application and want to know nothing about
 * dialects, transports or the IR. It pairs one of each and exposes convenient
 * methods.
 *
 * A class rather than a factory, so error mapping lives in a single inherited
 * method instead of wrapping each resource by hand — v0.1's `wrapError(adapter.files,
 * mapError)` had to be remembered for every new resource, and `class AxiumHelix
 * extends Helix` now lets the parent project add telemetry or caching without Helix
 * knowing.
 */

import { HelixError, isHelixError } from '../core/index.js';
import type {
  Capabilities,
  DecodedOperation,
  DecodedRequest,
  DecodedResponse,
  EncodeOptions,
  HelixEvent,
  HelixWarning,
  WireRequest,
  WireResponse,
} from '../core/index.js';
import { dialects } from '../dialects/index.js';
import type { Dialect } from '../dialects/index.js';
import type { Transport } from '../transports/index.js';

import type { ResourceContext } from './context.js';
import { Responses } from './resources/responses.js';
import { Files } from './resources/files.js';
import { Models } from './resources/models.js';
import { Test } from './resources/test.js';

export interface HelixConfig {
  /** Where to send requests and how to authenticate. */
  transport: Transport;
  /**
   * The translator. Resolved from `transport.dialect` when omitted, which is the
   * normal case — pass one explicitly only to use a dialect that is not in the
   * built-in registry.
   */
  dialect?: Dialect;
  /** Policy for parameters the target cannot express. Defaults to warning. */
  encodeOptions?: EncodeOptions;
  /**
   * Called when encoding drops or alters something.
   *
   * Opt-in rather than thrown, because passing one params object to several
   * providers is a legitimate use of this SDK, and one of them not supporting
   * `top_k` should not be fatal. Set `encodeOptions.onUnsupported: 'throw'` if it
   * should be.
   */
  onWarning?: (warnings: HelixWarning[]) => void;
}

export class Helix {
  readonly responses: Responses;
  readonly files: Files;
  readonly models: Models;
  readonly test: Test;

  readonly transport: Transport;
  readonly dialect: Dialect;

  private readonly encodeOptions?: EncodeOptions;
  private readonly onWarning?: (warnings: HelixWarning[]) => void;

  constructor(config: HelixConfig) {
    this.transport = config.transport;
    this.dialect = config.dialect ?? resolveDialect(config.transport);

    if (config.encodeOptions !== undefined) {
      this.encodeOptions = config.encodeOptions;
    }
    if (config.onWarning !== undefined) this.onWarning = config.onWarning;

    const ctx = this.createContext();
    this.responses = new Responses(ctx);
    this.files = new Files(ctx);
    this.models = new Models(ctx);
    this.test = new Test(ctx);
  }

  /** Shortcut to the transport's capabilities. Synchronous, spends no network. */
  get capabilities(): Capabilities {
    return this.transport.capabilities;
  }

  /**
   * The single point where anything thrown becomes a `HelixError`.
   *
   * Dialects and transports already throw `HelixError`, so what this catches is the
   * unexpected: a malformed provider payload, a bug here. Normalising it means a
   * consumer's `catch` only ever has one shape to handle — the promise v0.1 made
   * and broke by passing SDK exceptions through raw.
   *
   * `protected` so a subclass can wrap it for telemetry or retries.
   */
  protected async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (isHelixError(err)) throw err;
      throw new HelixError({
        category: 'unknown',
        message:
          err instanceof Error ? err.message : 'The request failed unexpectedly.',
        provider: this.dialect.name,
        cause: err,
      });
    }
  }

  private createContext(): ResourceContext {
    return {
      dialect: this.dialect,
      transport: this.transport,

      guard: (fn) => this.guard(fn),

      /**
       * Stamps the source with this instance's own dialect and chosen surface.
       *
       * The SDK builds requests from scratch rather than decoding a client's wire
       * format, so there is no incoming surface to preserve — but `encodeRequest`
       * needs one to pick a route, which is why `Dialect.defaultSurface` exists.
       *
       * `encodeOptions.surface` wins when set. It has to be stamped here and not
       * only passed to `encodeRequest`, because `decodeResponse` and `decodeStream`
       * read the shape to expect from `source.surface` — leaving the default here
       * would send an Interactions request and then try to read a
       * `generateContent` reply.
       */
      operation: (op: DecodedOperation): DecodedRequest => ({
        ...op,
        source: {
          dialect: this.dialect.name,
          surface: this.encodeOptions?.surface ?? this.dialect.defaultSurface,
        },
      }),

      encode: (op: DecodedRequest): WireRequest => {
        const { wire, warnings } = this.dialect.encodeRequest(
          op,
          this.encodeOptions,
        );
        if (warnings.length > 0) this.onWarning?.(warnings);
        return wire;
      },

      send: (wire: WireRequest): Promise<WireResponse> =>
        this.transport.send(wire),

      decode: (res: WireResponse, op: DecodedRequest): DecodedResponse =>
        this.dialect.decodeResponse(res, op),

      stream: (wire: WireRequest, op: DecodedRequest): AsyncIterable<HelixEvent> =>
        this.dialect.decodeStream(this.transport.sendStream(wire), op),
    };
  }
}

/**
 * Finds the dialect a transport speaks.
 *
 * This lookup is the entire coupling between the two axes: the transport names its
 * wire format, and nothing else about either side has to know the other.
 *
 * Throws rather than defaulting, because a wrong guess would produce requests a
 * provider rejects for reasons that look like a bug in the caller's code.
 */
function resolveDialect(transport: Transport): Dialect {
  const dialect = (dialects as Partial<Record<string, Dialect>>)[
    transport.dialect
  ];

  if (!dialect) {
    throw new HelixError({
      category: 'invalid_request',
      message: `No built-in dialect for '${transport.dialect}'. Pass one explicitly as config.dialect.`,
      provider: transport.dialect,
    });
  }
  return dialect;
}
