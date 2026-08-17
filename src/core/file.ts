/**
 * A stored file, normalised.
 *
 * The resource where providers diverge most, and the divergence is not cosmetic —
 * it is documented in `old_code/docs/adr/` and worth restating, because these are
 * the constraints the implementation will have to live with:
 *
 * - **OpenAI / Azure** — a real Files API. `purpose` and `expires_after` honoured.
 * - **Gemini** — a Files API with a **fixed 48 h retention**. `purpose` and
 *   `expires_after` are accepted and silently ignored.
 * - **Gemini Enterprise** — *no* Files API at all. Backed by Google Cloud
 *   Storage, so ids are `gs://bucket/object` and a bucket must be configured.
 *
 * Which means `file_id` is an opaque string whose shape depends on the endpoint,
 * and code must never parse it.
 */

import type { HelixObject } from './object.js';

/**
 * Why a file was uploaded. Mirrors OpenAI's set, since it is the only provider
 * that acts on the value; elsewhere it is metadata at best.
 */
export type HelixFilePurpose =
  | 'assistants'
  | 'batch'
  | 'fine-tune'
  | 'vision'
  | 'user_data'
  | 'evals';

/**
 * `processing` is real, not defensive: Gemini processes uploads asynchronously and
 * a file is unusable until it settles.
 */
export type HelixFileStatus = 'processing' | 'ready' | 'failed';

export interface FileObject {
  /**
   * Opaque. `file-…` on OpenAI, `files/…` on Gemini, `gs://…` on Gemini
   * Enterprise.
   */
  id: string;
  object: typeof HelixObject.File;
  bytes: number;
  filename: string;
  created_at: number | null;
  status: HelixFileStatus;
  status_details?: string;
  purpose?: HelixFilePurpose;
  expires_at?: number;
  /**
   * Reported by Gemini, not by OpenAI — which returns only a filename. Optional
   * because half the providers do not know it, and inferring it from the extension
   * would be a guess presented as fact.
   */
  mime_type?: string;
  metadata?: { provider: string; raw: unknown };
}

export interface FilesCreateParams {
  /**
   * Bytes plus a name. Not a `File` object: this package targets Node, where
   * callers usually have a buffer and a path rather than a browser `File`.
   */
  file: Uint8Array | string;
  filename: string;
  mime_type?: string;
  /** Honoured by OpenAI and Azure; ignored by Gemini, stored by Gemini Enterprise. */
  purpose?: HelixFilePurpose;
  /** Honoured by OpenAI only. Gemini's retention is fixed at 48 h. */
  expires_after?: { seconds: number };
}
