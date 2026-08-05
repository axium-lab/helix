/**
 * File storage.
 *
 * **Declared but not yet implemented.** The contract is in place — both
 * `DecodedOperation` and `DecodedResponse` carry `files.*` arms — so what remains
 * is bigger than mapping:
 *
 * 1. **No routes.** Neither dialect's `matchRoute` recognises a files path, so
 *    `decodeRequest` answers `not_found` for one today.
 * 2. **Uploads are multipart, not JSON**, so `WireRequest.body` will have to carry
 *    more than an object and `serialiseBody` will need to handle it.
 * 3. **Vertex has no files API at all**, and fronting Cloud Storage means a
 *    transport that speaks a second protocol.
 *
 * Signatures are final. `capabilities.files` already tells a caller whether the
 * endpoint could serve these at all, which is answerable today without spending a
 * request.
 */

import { HelixError } from '../../core/index.js';
import type { FileObject, FilesCreateParams } from '../../core/index.js';
import type { ResourceContext } from '../context.js';

const NOT_IMPLEMENTED =
  'files.* is not implemented yet: the dialects have no files routes, and uploads ' +
  'need multipart support in WireRequest.body.';

export class Files {
  constructor(private readonly ctx: ResourceContext) {}

  private fail(): Promise<never> {
    return Promise.reject(
      new HelixError({
        category: 'server_error',
        message: NOT_IMPLEMENTED,
        provider: this.ctx.dialect.name,
      }),
    );
  }

  create(_params: FilesCreateParams): Promise<FileObject> {
    return this.fail();
  }

  get(_id: string): Promise<FileObject> {
    return this.fail();
  }

  list(): Promise<FileObject[]> {
    return this.fail();
  }

  delete(_id: string): Promise<{ id: string; deleted: true }> {
    return this.fail();
  }
}
