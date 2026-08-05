/**
 * Model listing.
 *
 * A note on what these return: `ModelInfo` requires only `id`, because the two
 * providers report almost disjoint sets of fields. OpenAI gives `created` and
 * `owned_by`; Gemini gives display name, description and token limits, and no
 * timestamp at all. Code that depends on anything beyond `id` should check for it.
 */

import { expectOperation } from '../../core/index.js';
import type { ModelInfo } from '../../core/index.js';
import type { ResourceContext } from '../context.js';

export class Models {
  constructor(private readonly ctx: ResourceContext) {}

  /**
   * Every model the endpoint exposes.
   *
   * Returned in the provider's own order, deliberately not sorted. v0.1 sorted by
   * id; that discards whatever ordering the provider chose — which can be
   * meaningful — in exchange for something the caller can do in one line.
   */
  list(): Promise<ModelInfo[]> {
    return this.ctx.guard(async () => {
      const op = this.ctx.operation({ operation: 'models.list' });
      const res = await this.ctx.send(this.ctx.encode(op));
      return expectOperation(
        this.ctx.decode(res, op),
        'models.list',
        this.ctx.dialect.name,
      ).models;
    });
  }

  get(id: string): Promise<ModelInfo> {
    return this.ctx.guard(async () => {
      const op = this.ctx.operation({ operation: 'models.get', model: id });
      const res = await this.ctx.send(this.ctx.encode(op));
      return expectOperation(
        this.ctx.decode(res, op),
        'models.get',
        this.ctx.dialect.name,
      ).model;
    });
  }
}
