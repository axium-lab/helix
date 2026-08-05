/**
 * File storage.
 *
 * **Declared but not yet implemented**, for two reasons stacked on top of each
 * other:
 *
 * 1. The same `DecodedResponse` gap that blocks `models.*` — a `FileObject` is not
 *    a `HelixResponse` either.
 * 2. `DecodedRequest` has no `files.*` arms yet, and uploads are multipart rather
 *    than JSON, so `WireRequest.body` will need to carry more than an object.
 *
 * Signatures are final. `capabilities.files` already tells a caller whether the
 * endpoint could serve these at all, which is answerable today without spending a
 * request.
 */

import { HelixError } from '../../core/index.js';
import type { FileObject, FilesCreateParams } from '../../core/index.js';
import type { ResourceContext } from '../context.js';

const NOT_IMPLEMENTED =
  'files.* is not implemented yet: it needs files.* arms on DecodedRequest, a ' +
  'DecodedResponse type in core/, and multipart support in WireRequest.body.';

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
