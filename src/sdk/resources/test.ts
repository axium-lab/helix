/**
 * Connectivity checking.
 *
 * Implementable today, unlike `models.*` and `files.*`, and the reason is worth
 * noting: this only needs to know whether the request was **accepted**, not what
 * came back. So it stops at the HTTP status and never calls `decodeResponse` —
 * which is exactly the method blocked by the `DecodedResponse` gap.
 */

import type { ResourceContext } from '../context.js';

export class Test {
  constructor(private readonly ctx: ResourceContext) {}

  /**
   * Whether the credentials and address work.
   *
   * **Never throws.** A health check that can throw is a health check every caller
   * has to wrap, and one that will eventually take down whatever polls it.
   *
   * Uses the model-listing route because it is the cheapest request that still
   * exercises auth: no tokens generated, nothing billed.
   */
  async connection(): Promise<boolean> {
    try {
      const op = this.ctx.operation({ operation: 'models.list' });
      const res = await this.ctx.send(this.ctx.encode(op));
      return res.status < 400;
    } catch {
      // A transport failure, a bad base URL, an unroutable host — all of them mean
      // the same thing here.
      return false;
    }
  }
}
