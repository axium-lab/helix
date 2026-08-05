/**
 * OpenAI file payloads ⇄ `FileObject`, and uploads ⇄ `MultipartBody`.
 *
 * The simpler of the two dialects for files: a real Files API, one multipart
 * request per upload, and a shape close to the IR. Gemini needs a two-step
 * resumable protocol and reports entirely different fields.
 *
 * Wire shape, captured live:
 *
 * ```json
 * { "id": "file-…", "object": "file", "bytes": 5, "created_at": 1704558422,
 *   "filename": "h.txt", "purpose": "user_data", "status": "processed" }
 * ```
 */

import { HelixError, HelixObject } from '../../core/index.js';
import type {
  FileObject,
  FilesCreateParams,
  HelixFilePurpose,
  HelixFileStatus,
  MultipartBody,
  WireResponse,
} from '../../core/index.js';
import { PROVIDER } from './shared.js';

const PURPOSES: ReadonlySet<string> = new Set<HelixFilePurpose>([
  'assistants',
  'batch',
  'fine-tune',
  'vision',
  'user_data',
  'evals',
]);

/* ────────────────────────────── decode ────────────────────────────── */

export function decodeFileObject(res: WireResponse): FileObject {
  const file = toFileObject(res.body);
  if (!file) {
    throw new HelixError({
      category: 'server_error',
      message: 'OpenAI returned a file payload with no id.',
      provider: PROVIDER,
    });
  }
  return file;
}

export function decodeFileList(res: WireResponse): FileObject[] {
  const body = (res.body ?? {}) as Record<string, unknown>;
  const data = Array.isArray(body.data) ? body.data : [];

  return data
    .map((entry) => toFileObject(entry))
    .filter((file): file is FileObject => file !== null);
}

export function decodeFileDelete(res: WireResponse): {
  id: string;
  deleted: true;
} {
  const body = (res.body ?? {}) as Record<string, unknown>;
  return {
    id: typeof body.id === 'string' ? body.id : '',
    // Always `true`: a failed delete arrives as an error status, which the
    // dialect turned into a throw long before this point.
    deleted: true,
  };
}

function toFileObject(entry: unknown): FileObject | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const f = entry as Record<string, unknown>;
  if (typeof f.id !== 'string' || f.id === '') return null;

  const file: FileObject = {
    id: f.id,
    object: HelixObject.File,
    bytes: typeof f.bytes === 'number' ? f.bytes : 0,
    filename: typeof f.filename === 'string' ? f.filename : '',
    created_at: typeof f.created_at === 'number' ? f.created_at : null,
    status: toStatus(f.status),
    metadata: { provider: PROVIDER, raw: entry },
  };

  if (typeof f.status_details === 'string') {
    file.status_details = f.status_details;
  }
  if (typeof f.purpose === 'string' && PURPOSES.has(f.purpose)) {
    file.purpose = f.purpose as HelixFilePurpose;
  }
  if (typeof f.expires_at === 'number') file.expires_at = f.expires_at;

  return file;
}

/**
 * `uploaded` and `processed` both mean usable.
 *
 * OpenAI marks these fields deprecated because internally they only matter for
 * fine-tuning, but they remain the only report of file state — and they matter
 * here, because on Gemini the equivalent genuinely is asynchronous.
 */
function toStatus(status: unknown): HelixFileStatus {
  switch (status) {
    case 'uploaded':
    case 'processed':
      return 'ready';
    case 'error':
      return 'failed';
    default:
      return 'processing';
  }
}

/**
 * A multipart upload → `FilesCreateParams`.
 *
 * The inbound direction, for a proxy: the caller parses the HTTP multipart with
 * whatever its framework provides and hands over a `MultipartBody`, which is the
 * exchange format in both directions.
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
  if (filePart.contentType !== undefined) {
    params.mime_type = filePart.contentType;
  }

  const purpose = parts.find((p) => p.name === 'purpose')?.value;
  if (typeof purpose === 'string' && PURPOSES.has(purpose)) {
    params.purpose = purpose as HelixFilePurpose;
  }

  // OpenAI expresses nested fields with bracket notation in multipart.
  const seconds = parts.find((p) => p.name === 'expires_after[seconds]')?.value;
  if (typeof seconds === 'string' && seconds !== '') {
    const parsed = Number.parseInt(seconds, 10);
    if (!Number.isNaN(parsed)) params.expires_after = { seconds: parsed };
  }

  return params;
}

/* ────────────────────────────── encode ────────────────────────────── */

/**
 * `FilesCreateParams` → the multipart body OpenAI expects.
 *
 * Plain data, not a `FormData`: the transport builds the real thing at the last
 * moment, which keeps this inspectable in a test.
 */
export function encodeUploadBody(params: FilesCreateParams): MultipartBody {
  const parts: MultipartBody['parts'] = [
    {
      name: 'purpose',
      // Required by OpenAI. `user_data` is the general-purpose value and the one
      // that works for file inputs to a model.
      value: params.purpose ?? 'user_data',
    },
    {
      name: 'file',
      value: params.file,
      filename: params.filename,
      ...(params.mime_type !== undefined && { contentType: params.mime_type }),
    },
  ];

  if (params.expires_after !== undefined) {
    // `created_at` is the only anchor OpenAI accepts, so it is not exposed on
    // `FilesCreateParams` — there is nothing for a caller to choose.
    parts.push({ name: 'expires_after[anchor]', value: 'created_at' });
    parts.push({
      name: 'expires_after[seconds]',
      value: String(params.expires_after.seconds),
    });
  }

  return { kind: 'multipart', parts };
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
    body: { object: 'list', data: files.map(toWireFile) },
  };
}

export function encodeFileDelete(deleted: {
  id: string;
  deleted: true;
}): WireResponse {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: { id: deleted.id, object: 'file', deleted: true },
  };
}

/**
 * Note the `created_at` default: it is a required number here, but Gemini reports
 * ISO timestamps that may be absent. `0` reads as 1970 — visibly wrong rather than
 * plausibly wrong, the same choice made for models.
 */
function toWireFile(file: FileObject): Record<string, unknown> {
  return {
    id: file.id,
    object: 'file',
    bytes: file.bytes,
    created_at: file.created_at ?? 0,
    filename: file.filename,
    purpose: file.purpose ?? 'user_data',
    status: fromStatus(file.status),
    ...(file.expires_at !== undefined && { expires_at: file.expires_at }),
    ...(file.status_details !== undefined && {
      status_details: file.status_details,
    }),
  };
}

function fromStatus(status: HelixFileStatus): string {
  switch (status) {
    case 'ready':
      return 'processed';
    case 'failed':
      return 'error';
    case 'processing':
      return 'uploaded';
  }
}
