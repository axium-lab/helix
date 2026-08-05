/**
 * Model listing.
 *
 * **Declared but not yet implemented**, and the reason is a real gap in `core/`
 * rather than missing work here: `Dialect.decodeResponse` is typed to return a
 * `HelixResponse`, and a list of models is not one. Closing it needs a
 * `DecodedResponse` union mirroring `DecodedRequest` — a change to the public
 * contract, deferred to the resources phase.
 *
 * The signatures are final, so the shape of the API is settled and only the bodies
 * change. Calling either throws a `HelixError` saying exactly that, rather than
 * returning an empty array that would read as "this provider has no models".
 */

import { HelixError } from '../../core/index.js';
import type { ModelInfo } from '../../core/index.js';
import type { ResourceContext } from '../context.js';

const NOT_IMPLEMENTED =
  'models.* is not implemented yet: it needs a DecodedResponse type in core/, ' +
  'since decodeResponse currently returns HelixResponse. Use test.connection() ' +
  'to verify credentials in the meantime.';

export class Models {
  constructor(private readonly ctx: ResourceContext) {}

  list(): Promise<ModelInfo[]> {
    return Promise.reject(
      new HelixError({
        category: 'server_error',
        message: NOT_IMPLEMENTED,
        provider: this.ctx.dialect.name,
      }),
    );
  }

  get(_id: string): Promise<ModelInfo> {
    return Promise.reject(
      new HelixError({
        category: 'server_error',
        message: NOT_IMPLEMENTED,
        provider: this.ctx.dialect.name,
      }),
    );
  }
}
