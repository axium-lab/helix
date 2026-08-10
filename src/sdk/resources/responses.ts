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

  /**
   * Fetches a stored response by id.
   *
   * Only meaningful where the endpoint stores them — check
   * `helix.capabilities.responseState` first. A dialect pointed at a stateless
   * surface throws `invalid_request` rather than building a URL that would 404.
   */
  get(id: string): Promise<HelixResponse> {
    return this.ctx.guard(async () => {
      const op = this.ctx.operation({ operation: 'responses.get', responseId: id });
      const res = await this.ctx.send(this.ctx.encode(op));
      return expectOperation(
        this.ctx.decode(res, op),
        'responses.get',
        this.ctx.dialect.name,
      ).response;
    });
  }

  /**
   * Stops a response that is still running.
   *
   * Returns the resource in its cancelled state rather than an acknowledgement,
   * which is why this resolves to a `HelixResponse` like `get` does. Applies to
   * `background` responses; one that already finished is not cancellable.
   */
  cancel(id: string): Promise<HelixResponse> {
    return this.ctx.guard(async () => {
      const op = this.ctx.operation({
        operation: 'responses.cancel',
        responseId: id,
      });
      const res = await this.ctx.send(this.ctx.encode(op));
      return expectOperation(
        this.ctx.decode(res, op),
        'responses.cancel',
        this.ctx.dialect.name,
      ).response;
    });
  }

  /** Deletes a stored response. The id comes back from the request, not the body. */
  delete(id: string): Promise<{ id: string; deleted: true }> {
    return this.ctx.guard(async () => {
      const op = this.ctx.operation({
        operation: 'responses.delete',
        responseId: id,
      });
      const res = await this.ctx.send(this.ctx.encode(op));
      return expectOperation(
        this.ctx.decode(res, op),
        'responses.delete',
        this.ctx.dialect.name,
      ).deleted;
    });
  }
}
