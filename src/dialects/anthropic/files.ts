/**
 * Anthropic file payloads ⇄ `FileObject`, and uploads ⇄ `MultipartBody`.
 *
 * A real Files API, one multipart request per upload, like OpenAI's — with
 * three differences that shape this file:
 *
 * - **No `purpose`.** A file is a file; what it is for is decided by the content
 *   block that references it. The field is dropped with a warning.
 * - **No status.** An upload is usable the moment it returns, so every file is
 *   `ready`.
 * - **Expiry is set at upload** as `expires_in_seconds`, which is what
 *   `expires_after.seconds` becomes.
 *
 * Wire shape, captured from llm-mock and matching the documented one:
 *
 * ```json
 * { "id": "file_011CNha8iCJcU1wXNR6q4V8w", "type": "file", "filename": "doc.pdf",
 *   "mime_type": "application/pdf", "size_bytes": 1024000,
 *   "created_at": "2025-01-01T00:00:00Z", "downloadable": false, "expires_at": null }
 * ```
 *
 * The list envelope comes in two shapes: `{ data, next_page }` without a beta
 * header, and `{ data, has_more, first_id, last_id }` with the legacy
 * `files-api-2025-04-14` one. Only `data` is read, so both decode alike.
 */

import { HelixError, HelixObject } from '../../core/index.js';
import type {
  EncodeOptions,
  FileObject,
  FilesCreateParams,
  HelixWarning,
  MultipartBody,
  WireResponse,
} from '../../core/index.js';
import { PROVIDER, createWarner, record, toEpochSeconds, toRfc3339 } from './shared.js';

/* ────────────────────────────── decode ────────────────────────────── */

export function decodeFileObject(res: WireResponse): FileObject {
  const file = toFileObject(res.body);
  if (!file) {
    throw new HelixError({
      category: 'server_error',
      message: 'Anthropic returned a file payload with no id.',
      provider: PROVIDER,
    });
  }
  return file;
}

export function decodeFileList(res: WireResponse): FileObject[] {
  const body = record(res.body);
  const data = Array.isArray(body?.data) ? body.data : [];

  return data
    .map((entry) => toFileObject(entry))
    .filter((file): file is FileObject => file !== null);
}

/** `{ "id": "file_…", "type": "file_deleted" }` */
export function decodeFileDelete(res: WireResponse): { id: string; deleted: true } {
  const body = record(res.body);
  return { id: typeof body?.id === 'string' ? body.id : '', deleted: true };
}

function toFileObject(entry: unknown): FileObject | null {
  const f = record(entry);
  if (!f || typeof f.id !== 'string' || f.id === '') return null;

  const file: FileObject = {
    id: f.id,
    object: HelixObject.File,
    bytes: typeof f.size_bytes === 'number' ? f.size_bytes : 0,
    filename: typeof f.filename === 'string' ? f.filename : '',
    created_at: toEpochSeconds(f.created_at),
    // Usable as soon as it exists; this API has no processing state.
    status: 'ready',
    metadata: { provider: PROVIDER, raw: entry },
  };

  if (typeof f.mime_type === 'string') file.mime_type = f.mime_type;
  const expires = toEpochSeconds(f.expires_at);
  if (expires !== null) file.expires_at = expires;

  return file;
}

/**
 * A multipart upload → `FilesCreateParams`, for a proxy. The caller parses the
 * HTTP multipart with its framework and hands over a `MultipartBody`.
 */
export function decodeUploadBody(body: unknown): FilesCreateParams {
  const multipart = body as MultipartBody | undefined;
  const parts = Array.isArray(multipart?.parts) ? multipart.parts : [];

  const filePart = parts.find((p) => p.name === 'file');
  if (!filePart) {
    throw new HelixError({
      category: 'invalid_request',
      message: "Missing required multipart field: 'file'.",
      provider: PROVIDER,
    });
  }

  const params: FilesCreateParams = {
    file: filePart.value,
    filename: filePart.filename ?? 'file',
  };
  if (filePart.contentType !== undefined) params.mime_type = filePart.contentType;

  const seconds = parts.find((p) => p.name === 'expires_in_seconds')?.value;
  if (typeof seconds === 'string' && seconds !== '') {
    const parsed = Number.parseInt(seconds, 10);
    if (!Number.isNaN(parsed)) params.expires_after = { seconds: parsed };
  }

  return params;
}

/* ────────────────────────────── encode ────────────────────────────── */

export interface EncodedUpload {
  body: MultipartBody;
  warnings: HelixWarning[];
}

export function encodeUploadBody(
  params: FilesCreateParams,
  opts?: EncodeOptions,
): EncodedUpload {
  const { warn, warnings } = createWarner(opts);

  if (params.purpose !== undefined) {
    warn(
      'unsupported_param',
      'Anthropic has no notion of file purpose; it was dropped.',
      'purpose',
    );
  }

  const parts: MultipartBody['parts'] = [
    {
      name: 'file',
      value: params.file,
      filename: params.filename,
      ...(params.mime_type !== undefined && { contentType: params.mime_type }),
    },
  ];
  if (params.expires_after !== undefined) {
    parts.push({ name: 'expires_in_seconds', value: String(params.expires_after.seconds) });
  }

  return { body: { kind: 'multipart', parts }, warnings };
}

export function encodeFileObject(file: FileObject): WireResponse {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: toWireFile(file),
  };
}

export function encodeFileList(files: FileObject[]): WireResponse {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: { data: files.map(toWireFile), next_page: null },
  };
}

export function encodeFileDelete(deleted: { id: string; deleted: true }): WireResponse {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: { id: deleted.id, type: 'file_deleted' },
  };
}

/**
 * `mime_type` is required on this wire and OpenAI never reports one, so a file
 * from there goes out as `application/octet-stream` — the honest "unknown"
 * rather than a guess from the extension.
 */
function toWireFile(file: FileObject): Record<string, unknown> {
  return {
    id: file.id,
    type: 'file',
    filename: file.filename,
    mime_type: file.mime_type ?? 'application/octet-stream',
    size_bytes: file.bytes,
    created_at: toRfc3339(file.created_at),
    downloadable: false,
    expires_at: file.expires_at !== undefined ? toRfc3339(file.expires_at) : null,
  };
}
