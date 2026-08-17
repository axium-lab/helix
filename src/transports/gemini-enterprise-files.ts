/**
 * Files for Gemini Enterprise, backed by Google Cloud Storage.
 *
 * Gemini Enterprise has no Files API. What it has instead is `fileData.fileUri`, which
 * accepts a `gs://bucket/object` URI — and the `gemini` dialect already maps IR
 * `file_id` ⇄ `fileUri` in both directions. So the whole job here is to make
 * `files.*` put bytes where such a URI can point, and to answer in the shape the
 * dialect's decoders already read.
 *
 * That last part is what keeps this contained: `handle()` returns a `WireResponse`
 * carrying a Gemini-shaped file record, so `decodeFileObject` and friends work
 * unchanged and never learn that Cloud Storage exists. The `id` is the `gs://`
 * URI, which `core/file.ts` already documents as this endpoint's opaque form.
 *
 * ---
 *
 * ## This is the third place a transport reads a body
 *
 * `transport.ts` states that a transport never inspects payloads, lists Azure and
 * Gemini's resumable upload as the two exceptions, and warns that **a third one
 * should grow the contract into multi-step operations rather than be collected**.
 *
 * The warning stands, and this file is not quite the case it was written about:
 * an upload arrives as a `MultipartBody` that the dialect assembled precisely so
 * a transport could take it apart — the same reading `gemini.ts` already does in
 * `resumableUpload`. What is genuinely new is that this one **synthesises a
 * response** rather than relaying one.
 *
 * If a fourth appears, the contract should grow. The shape it wants is an
 * operation that can express "several round trips, possibly to a different
 * service", which would absorb Gemini's resumable upload and this at once.
 *
 * ---
 *
 * ## Why the dependency is optional
 *
 * `@google-cloud/storage` is the one piece of this package that is not `fetch`.
 * It is heavy and drags a large transitive tree, so it is declared in
 * `optionalDependencies` and loaded with a dynamic `import()` reached only when
 * `bucketUri` is configured. Someone using Helix for OpenAI never installs it,
 * and the package keeps its promise of no *required* runtime dependencies.
 */

import { HelixError, isMultipartBody } from '../core/index.js';
import type {
  MultipartPart,
  WireRequest,
  WireResponse,
} from '../core/index.js';
import type { GoogleAuth, ServiceAccountKey } from './google-auth.js';

export interface GeminiEnterpriseFilesConfig {
  /** `gs://bucket` or `gs://bucket/prefix`. */
  bucketUri: string;
  /** Shared with the transport, so one set of credentials serves both. */
  auth: GoogleAuth;
  credentials?: ServiceAccountKey;
  projectId: string;
}

/** Where uploads land. */
export interface GcsLocation {
  bucket: string;
  /** May be empty. Never has a leading or trailing slash. */
  prefix: string;
}

/**
 * The minimum of `@google-cloud/storage` this file uses.
 *
 * Declared locally rather than imported as a type, so the package name appears
 * nowhere in the emitted `.d.ts` — `scripts/check-dist.mjs` fails the build if it
 * does, which is what stops an optional dependency becoming a peer dependency by
 * accident.
 */
interface StorageLike {
  bucket(name: string): BucketLike;
}

interface BucketLike {
  file(path: string): FileLike;
  getFiles(options: { prefix?: string }): Promise<[FileLike[]]>;
}

interface FileLike {
  name: string;
  save(data: Uint8Array, options: { contentType?: string }): Promise<unknown>;
  delete(): Promise<unknown>;
  getMetadata(): Promise<[GcsMetadata]>;
}

interface GcsMetadata {
  name?: string;
  size?: string | number;
  contentType?: string;
  timeCreated?: string;
  metadata?: Record<string, string>;
}

export class GeminiEnterpriseFiles {
  private readonly location: GcsLocation;
  private readonly config: GeminiEnterpriseFilesConfig;
  private storage: Promise<StorageLike> | undefined;

  constructor(config: GeminiEnterpriseFilesConfig) {
    this.config = config;
    this.location = parseBucketUri(config.bucketUri);
  }

  /**
   * Serves a file operation, answering in the shape the gemini dialect reads.
   *
   * The route is recovered from the path the dialect built, which is the only
   * place the operation is recorded by the time a request reaches a transport.
   */
  async handle(req: WireRequest): Promise<WireResponse> {
    const path = (req.path.split('?')[0] ?? '').replace(
      /^\/v\d+[a-z]*\d*(?=\/)/,
      '',
    );

    // Cloud Storage raises its own error type, which would otherwise reach the
    // caller unmapped and break the promise that every failure is a `HelixError`.
    // The dialect never sees these, because it never sees this backend.
    try {
      if (req.method === 'POST') return await this.create(req);
      if (req.method === 'DELETE') return await this.delete(idFromPath(path));
      if (path === '/files') return await this.list();
      return await this.get(idFromPath(path));
    } catch (err) {
      throw asHelixError(err);
    }
  }

  private async create(req: WireRequest): Promise<WireResponse> {
    const part = uploadPartOf(req.body);
    const bytes =
      typeof part.value === 'string'
        ? new TextEncoder().encode(part.value)
        : part.value;

    const filename = part.filename ?? 'file';
    const object = this.objectPath(filename);
    const contentType = part.contentType ?? 'application/octet-stream';

    const file = (await this.bucket()).file(object);
    await file.save(bytes, { contentType });

    // Synthesised rather than re-read: `save` already told us everything the
    // record needs, and a round trip to `getMetadata` would only add latency and
    // a window where the object is not yet consistent.
    return wireFile({
      name: buildGsUri(this.location.bucket, object),
      displayName: filename,
      mimeType: contentType,
      sizeBytes: String(bytes.byteLength),
      createTime: new Date().toISOString(),
    });
  }

  private async get(id: string): Promise<WireResponse> {
    const { object } = this.resolve(id);
    const [metadata] = await (await this.bucket()).file(object).getMetadata();
    return wireFile(this.toRecord(object, metadata));
  }

  private async list(): Promise<WireResponse> {
    const options = this.location.prefix
      ? { prefix: `${this.location.prefix}/` }
      : {};
    const [files] = await (await this.bucket()).getFiles(options);

    const records = await Promise.all(
      files.map(async (file) => {
        const [metadata] = await file.getMetadata();
        return this.toRecord(file.name, metadata);
      }),
    );

    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: { files: records },
    };
  }

  private async delete(id: string): Promise<WireResponse> {
    const { object } = this.resolve(id);
    await (await this.bucket()).file(object).delete();
    // Gemini answers a delete with an empty body, and the dialect takes the id
    // from the request. Matching that keeps the decoder unaware of the backend.
    return { status: 200, headers: {}, body: {} };
  }

  /**
   * The object name for an id.
   *
   * Ids are `gs://` URIs, so the bucket is carried in the id itself. It is
   * checked against the configured one rather than trusted: following a URI to
   * another bucket would let a file id decide which bucket a delete lands in.
   */
  private resolve(id: string): { object: string } {
    if (!id.startsWith('gs://')) {
      // A bare object name, which is what a caller gets if they pass the tail of
      // an id. Accepted, since the bucket is unambiguous.
      return { object: id };
    }

    const { bucket, object } = parseGsUri(id);
    if (bucket !== this.location.bucket) {
      throw new HelixError({
        category: 'invalid_request',
        message:
          `File id "${id}" is in bucket "${bucket}", but this transport is ` +
          `configured for "${this.location.bucket}".`,
        provider: PROVIDER,
      });
    }
    return { object };
  }

  private toRecord(object: string, metadata: GcsMetadata): GeminiFileRecord {
    const record: GeminiFileRecord = {
      name: buildGsUri(this.location.bucket, object),
      displayName: basename(object),
      sizeBytes: String(metadata.size ?? 0),
    };
    if (metadata.contentType !== undefined) record.mimeType = metadata.contentType;
    if (metadata.timeCreated !== undefined) record.createTime = metadata.timeCreated;
    return record;
  }

  /**
   * A unique object path under the configured prefix.
   *
   * The filename alone would let two uploads of `report.pdf` overwrite each
   * other silently, and Cloud Storage has no id generator of its own — unlike the
   * Files APIs this stands in for, which mint one.
   */
  private objectPath(filename: string): string {
    const unique = `${Date.now().toString(36)}-${randomSuffix()}`;
    const name = `${unique}-${sanitiseObjectName(filename)}`;
    return this.location.prefix ? `${this.location.prefix}/${name}` : name;
  }

  /** Loaded once, on first use, and only when files were configured. */
  private bucket(): Promise<BucketLike> {
    this.storage ??= loadStorage(this.config);
    return this.storage.then((storage) => storage.bucket(this.location.bucket));
  }
}

const PROVIDER = 'gemini-enterprise';

interface GeminiFileRecord {
  name: string;
  displayName: string;
  sizeBytes: string;
  mimeType?: string;
  createTime?: string;
}

/** The `{ file: {…} }` envelope an upload answers with, per `decodeFileObject`. */
function wireFile(record: GeminiFileRecord): WireResponse {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: { file: record },
  };
}

async function loadStorage(config: GeminiEnterpriseFilesConfig): Promise<StorageLike> {
  let module: { Storage: new (options: Record<string, unknown>) => StorageLike };

  try {
    module = (await import('@google-cloud/storage')) as unknown as typeof module;
  } catch (cause) {
    throw new HelixError({
      category: 'invalid_request',
      message:
        'Files on Gemini Enterprise are backed by Cloud Storage, which needs the ' +
        'optional peer `@google-cloud/storage`. Install it, or drop `bucketUri` ' +
        'and pass a "gs://bucket/object" URI directly as `file_id`.',
      provider: PROVIDER,
      cause,
    });
  }

  return new module.Storage({
    projectId: config.projectId,
    ...(config.credentials !== undefined && { credentials: config.credentials }),
  });
}

/**
 * Cloud Storage's errors, in Helix's shape.
 *
 * Two are worth naming rather than passing through, because the raw text sends
 * people to the wrong place:
 *
 * - **"Could not load the default credentials"** means `Storage` fell back to ADC
 *   because no service account was configured here. That is correct on Cloud Run
 *   and useless on a laptop, and it is *especially* confusing for someone who set
 *   `accessToken` and reasonably expected it to cover files — it cannot, because
 *   the Storage client mints its own and takes a key, not a bearer token.
 * - **404** on a `get` or `delete`, which is `not_found`, not a server fault.
 */
function asHelixError(err: unknown): HelixError {
  if (err instanceof HelixError) return err;

  const message = err instanceof Error ? err.message : String(err);
  const status = (err as { code?: unknown })?.code;

  if (message.includes('Could not load the default credentials')) {
    return new HelixError({
      category: 'auth_error',
      message:
        'Cloud Storage found no credentials. Files on Gemini Enterprise use the ' +
        'Storage client, which needs `credentials` (a service account key) or ' +
        'Application Default Credentials — an `accessToken` or `getAccessToken` ' +
        'authenticates Gemini Enterprise itself but cannot be handed to Storage.',
      provider: PROVIDER,
      cause: err,
    });
  }

  if (status === 404) {
    return new HelixError({
      category: 'not_found',
      message,
      provider: PROVIDER,
      httpStatus: 404,
      cause: err,
    });
  }

  return new HelixError({
    category: typeof status === 'number' && status === 403
      ? 'permission_denied'
      : 'server_error',
    message: `Cloud Storage: ${message}`,
    provider: PROVIDER,
    ...(typeof status === 'number' && { httpStatus: status }),
    cause: err,
  });
}

/* ──────────────────────────── gs:// URI helpers ──────────────────────────── */

/**
 * `gs://bucket/prefix` → `{ bucket, prefix }`.
 *
 * Carried over from v0.1, where it was paid for against a real bucket.
 */
export function parseBucketUri(uri: string): GcsLocation {
  if (!uri.startsWith('gs://')) {
    throw new HelixError({
      category: 'invalid_request',
      message: `bucketUri must be a gs:// URI, got "${uri}".`,
      provider: PROVIDER,
    });
  }

  const rest = uri.slice('gs://'.length);
  const slash = rest.indexOf('/');
  if (slash === -1) return { bucket: rest, prefix: '' };

  return {
    bucket: rest.slice(0, slash),
    prefix: rest.slice(slash + 1).replace(/^\/+|\/+$/g, ''),
  };
}

export function buildGsUri(bucket: string, object: string): string {
  return `gs://${bucket}/${object}`;
}

export function parseGsUri(uri: string): { bucket: string; object: string } {
  const rest = uri.slice('gs://'.length);
  const slash = rest.indexOf('/');
  if (slash === -1) return { bucket: rest, object: '' };
  return { bucket: rest.slice(0, slash), object: rest.slice(slash + 1) };
}

/* ─────────────────────────────── plumbing ─────────────────────────────── */

/**
 * The id out of a path the dialect built.
 *
 * `routeFor` writes `/v1beta/files/{id}`, and on this endpoint the id is a
 * `gs://` URI, whose own slashes survive into the path. So everything after
 * `/files/` is the id — splitting on `/` would truncate it.
 */
function idFromPath(path: string): string {
  const prefix = '/files/';
  return path.startsWith(prefix) ? decodeURIComponent(path.slice(prefix.length)) : '';
}

function uploadPartOf(body: unknown): MultipartPart {
  if (!isMultipartBody(body)) {
    throw new HelixError({
      category: 'invalid_request',
      message: 'A Gemini Enterprise file upload requires a multipart body.',
      provider: PROVIDER,
    });
  }
  const file = body.parts.find((part) => part.name === 'file');
  if (!file) {
    throw new HelixError({
      category: 'invalid_request',
      message: "Missing required multipart field: 'file'.",
      provider: PROVIDER,
    });
  }
  return file;
}

function basename(object: string): string {
  const parts = object.split('/');
  return parts[parts.length - 1] ?? object;
}

/** Keeps a filename usable as an object name without inventing one. */
function sanitiseObjectName(filename: string): string {
  return basename(filename).replace(/[^\w.\-]+/g, '_') || 'file';
}

function randomSuffix(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
