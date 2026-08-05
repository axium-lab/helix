/**
 * Text generation — the call that matters.
 */

import { expectOperation } from '../../core/index.js';
import type {
  HelixEvent,
  HelixRequest,
  HelixResponse,
} from '../../core/index.js';
import type { ResourceContext } from '../context.js';

export class Responses {
  constructor(private readonly ctx: ResourceContext) {}

  /**
   * Sends the request and waits for the whole answer.
   *
   * Four steps, hidden: encode → prepare+send → decode, with anything thrown
   * normalised into a `HelixError` on the way out.
   */
  create(params: HelixRequest): Promise<HelixResponse> {
    return this.ctx.guard(async () => {
      const op = this.ctx.operation({
        operation: 'responses.create',
        stream: false,
        request: params,
      });
      const wire = this.ctx.encode(op);
      const res = await this.ctx.send(wire);
      // The SDK knows what it asked for, unlike a proxy handling arbitrary
      // requests, so it narrows instead of switching over every arm.
      return expectOperation(
        this.ctx.decode(res, op),
        'responses.create',
        this.ctx.dialect.name,
      ).response;
    });
  }

  /**
   * Sends the request and yields events as they arrive.
   *
   * Note this is **not** `async` and does not return a promise: it returns an
   * iterable immediately, and the request goes out when iteration starts. Making it
   * async would force `(await helix.responses.stream(…))` on every caller for no
   * benefit.
   *
   * The last event is `response.done`, carrying the fully accumulated
   * `HelixResponse` — which is why `create` could eventually be expressed as this
   * drained to its end.
   */
  stream(params: HelixRequest): AsyncIterable<HelixEvent> {
    const op = this.ctx.operation({
      operation: 'responses.create',
      stream: true,
      request: params,
    });
    const wire = this.ctx.encode(op);
    return this.ctx.stream(wire, op);
  }
}
