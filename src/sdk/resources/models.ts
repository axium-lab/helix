/**
 * Model listing.
 *
 * **Declared but not yet implemented.** The contract no longer blocks it —
 * `DecodedResponse` has a `models.list` arm and `Dialect.decodeResponse` returns it
 * — so what remains is per-dialect mapping work: turning OpenAI's `{ id, created,
 * owned_by }` and Gemini's `{ name, displayName, inputTokenLimit }` into
 * `ModelInfo`. The fixtures for both are already captured.
 *
 * Calling either throws rather than returning an empty array, which would read as
 * "this provider has no models".
 */

import { HelixError } from '../../core/index.js';
import type { ModelInfo } from '../../core/index.js';
import type { ResourceContext } from '../context.js';

const NOT_IMPLEMENTED =
  'models.* is not implemented yet: the dialects do not map model payloads to ' +
  'ModelInfo. Use test.connection() to verify credentials in the meantime.';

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
