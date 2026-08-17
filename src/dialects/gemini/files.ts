/**
 * Gemini file payloads ⇄ `FileObject`.
 *
 * Almost nothing lines up with OpenAI. Captured live:
 *
 * ```json
 * { "name": "files/mock-catalog-report", "displayName": "quarterly-report.pdf",
 *   "mimeType": "application/pdf", "sizeBytes": "20480",
 *   "createTime": "2023-12-15T07:15:24.000Z",
 *   "expirationTime": "2023-12-17T07:15:24.000Z", "sha256Hash": "…", "uri": "…" }
 * ```
 *
 * Three differences that need real conversion, not just renaming:
 *
 * 1. **`sizeBytes` is a string**, not a number.
 * 2. **Timestamps are ISO 8601**, not Unix epochs.
 * 3. **`expirationTime` is always `createTime + 48 h`** — the fixed retention this
 *    API imposes, confirmed against a live server. `expires_after` cannot change
 *    it, which is why encoding one produces a warning.
 *
 * The upload itself is not here: it takes a two-step resumable exchange that the
 * transport performs. This file only says what goes in it.
 */

import { HelixError, HelixObject } from '../../core/index.js';
import type {
  EncodeOptions,
  FileObject,
  FilesCreateParams,
  HelixFileStatus,
  HelixWarning,
  MultipartBody,
  WireResponse,
} from '../../core/index.js';
import { createWarner, PROVIDER } from './shared.js';

/* ────────────────────────────── decode ────────────────────────────── */

export function decodeFileObject(res: WireResponse): FileObject {
  const body = (res.body ?? {}) as Record<string, unknown>;
  // An upload answers `{ file: {…} }`; a lookup answers the record directly.
  const raw = typeof body.file === 'object' && body.file !== null ? body.file : body;

  const file = toFileObject(raw);
  if (!file) {
    throw new HelixError({
      category: 'server_error',
      message: 'Gemini returned a file payload with no name.',
      provider: PROVIDER,
    });
  }
  return file;
}

export function decodeFileList(res: WireResponse): FileObject[] {
  const body = (res.body ?? {}) as Record<string, unknown>;
  const files = Array.isArray(body.files) ? body.files : [];

  return files
    .map((entry) => toFileObject(entry))
    .filter((file): file is FileObject => file !== null);
}

/**
 * Gemini answers a delete with an empty body — no id, no confirmation.
 *
 * So the id comes from the request, which is the only place it exists. A failed
 * delete arrives as an error status and has already become a throw.
 */
export function decodeFileDelete(fileId: string): { id: string; deleted: true } {
  return { id: fileId, deleted: true };
}

function toFileObject(entry: unknown): FileObject | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const f = entry as Record<string, unknown>;
  if (typeof f.name !== 'string' || f.name === '') return null;

  const file: FileObject = {
    // The prefixed form is canonical: a file id is opaque and nothing should parse
    // it, unlike model ids where the bare form is comparable across providers.
    id: f.name,
    object: HelixObject.File,
    bytes: toBytes(f.sizeBytes),
    filename: typeof f.displayName === 'string' ? f.displayName : '',
    created_at: toEpoch(f.createTime),
    status: toStatus(f.state),
    metadata: { provider: PROVIDER, raw: entry },
  };

  if (typeof f.mimeType === 'string') file.mime_type = f.mimeType;

  const expires = toEpoch(f.expirationTime);
  if (expires !== null) file.expires_at = expires;

  if (typeof f.error === 'object' && f.error !== null) {
    const message = (f.error as Record<string, unknown>).message;
    if (typeof message === 'string') file.status_details = message;
  }

  return file;
}

/** A decimal string on the wire. */
function toBytes(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return 0;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** ISO 8601 → Unix seconds, which is what the IR uses. */
function toEpoch(value: unknown): number | null {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/**
 * Gemini processes uploads asynchronously, so `state` is meaningful here in a way
 * it is not on OpenAI.
 *
 * Absent state means ready: the field is omitted once processing has finished, and
 * every captured payload lacks it.
 */
function toStatus(state: unknown): HelixFileStatus {
  switch (state) {
    case 'PROCESSING':
      return 'processing';
    case 'FAILED':
      return 'failed';
    case 'ACTIVE':
    default:
      return 'ready';
  }
}

/**
 * A multipart description → `FilesCreateParams`.
 *
 * The inbound direction, for a proxy. Gemini carries no purpose and no expiry, so
 * there is only ever a file part to read.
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
  return params;
}

/* ────────────────────────────── encode ────────────────────────────── */

export interface EncodedUpload {
  body: MultipartBody;
  warnings: HelixWarning[];
}

/**
 * Describes an upload for the transport to perform.
 *
 * A `MultipartBody` even though Gemini never receives multipart: it is the
 * package's exchange format for "bytes plus a name", and the transport converts it
 * into whichever protocol the endpoint wants — resumable here, real multipart on
 * OpenAI, and object storage on Gemini Enterprise when that lands.
 */
export function encodeUploadBody(
  params: FilesCreateParams,
  opts?: EncodeOptions,
): EncodedUpload {
  const { warn, warnings } = createWarner(opts);

  if (params.purpose !== undefined) {
    warn(
      'unsupported_param',
      'Gemini has no notion of file purpose; it was dropped.',
      'purpose',
    );
  }
  if (params.expires_after !== undefined) {
    warn(
      'unsupported_param',
      'Gemini enforces a fixed 48-hour retention and ignores expires_after.',
      'expires_after',
    );
  }

  return {
    body: {
      kind: 'multipart',
      parts: [
        {
          name: 'file',
          value: params.file,
          filename: params.filename,
          ...(params.mime_type !== undefined && {
            contentType: params.mime_type,
          }),
        },
      ],
    },
    warnings,
  };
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
    body: { files: files.map(toWireFile) },
  };
}

/** Gemini confirms a delete with an empty object. */
export function encodeFileDelete(): WireResponse {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: {},
  };
}

function toWireFile(file: FileObject): Record<string, unknown> {
  return {
    // Re-added for a file that came from elsewhere, whose id has no prefix.
    name: file.id.startsWith('files/') ? file.id : `files/${file.id}`,
    displayName: file.filename,
    ...(file.mime_type !== undefined && { mimeType: file.mime_type }),
    // A string, as Gemini sends it.
    sizeBytes: String(file.bytes),
    ...(file.created_at !== null && { createTime: toIso(file.created_at) }),
    ...(file.expires_at !== undefined && {
      expirationTime: toIso(file.expires_at),
    }),
  };
}

function toIso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}
