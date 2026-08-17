/**
 * File storage.
 *
 * The resource where endpoints diverge most, and the divergence is not cosmetic —
 * it is what a caller has to plan around:
 *
 * - **OpenAI / Azure** — a real Files API. `purpose` and `expires_after` honoured.
 * - **Gemini** — a Files API with a **fixed 48 h retention**. `purpose` and
 *   `expires_after` are accepted and silently ignored, and uploading takes a
 *   two-step resumable exchange that the transport hides.
 * - **Gemini Enterprise** — no Files API at all. Backed by Google Cloud Storage
 *   when a `bucketUri` is configured, in which case ids are `gs://bucket/object` and
 *   `purpose` / `expires_after` are ignored; without one, its transport reports
 *   `capabilities.files: false` and these calls throw. Note that a `gs://` URI
 *   works as a `file_id` whether or not it came from here, so uploading through
 *   Helix is a convenience rather than a requirement.
 *
 * `id` is opaque and differs per endpoint (`file-…`, `files/…`, `gs://…`). Never
 * parse it.
 */

import { expectOperation } from '../../core/index.js';
import type { FileObject, FilesCreateParams } from '../../core/index.js';
import type { ResourceContext } from '../context.js';

export class Files {
  constructor(private readonly ctx: ResourceContext) {}

  /**
   * Uploads a file.
   *
   * The bytes go in as a `Uint8Array` — `readFile()` returns a `Buffer`, which is
   * one — and the whole file is held in memory. Multipart assembly, boundaries and
   * any provider-specific upload protocol are handled below this layer.
   */
  create(params: FilesCreateParams): Promise<FileObject> {
    return this.ctx.guard(async () => {
      const op = this.ctx.operation({ operation: 'files.create', file: params });
      const res = await this.ctx.send(this.ctx.encode(op));
      return expectOperation(
        this.ctx.decode(res, op),
        'files.create',
        this.ctx.dialect.name,
      ).file;
    });
  }

  get(id: string): Promise<FileObject> {
    return this.ctx.guard(async () => {
      const op = this.ctx.operation({ operation: 'files.get', fileId: id });
      const res = await this.ctx.send(this.ctx.encode(op));
      return expectOperation(
        this.ctx.decode(res, op),
        'files.get',
        this.ctx.dialect.name,
      ).file;
    });
  }

  list(): Promise<FileObject[]> {
    return this.ctx.guard(async () => {
      const op = this.ctx.operation({ operation: 'files.list' });
      const res = await this.ctx.send(this.ctx.encode(op));
      return expectOperation(
        this.ctx.decode(res, op),
        'files.list',
        this.ctx.dialect.name,
      ).files;
    });
  }

  delete(id: string): Promise<{ id: string; deleted: true }> {
    return this.ctx.guard(async () => {
      const op = this.ctx.operation({ operation: 'files.delete', fileId: id });
      const res = await this.ctx.send(this.ctx.encode(op));
      return expectOperation(
        this.ctx.decode(res, op),
        'files.delete',
        this.ctx.dialect.name,
      ).deleted;
    });
  }
}
