/**
 * Google AI Studio — one of the two endpoints that speak the `gemini` dialect.
 *
 * The other is `enterprise.ts`: same dialect, service account auth, a
 * regional host, and files backed by Cloud Storage. That it is a transport and
 * not a dialect is the whole payoff of splitting the axes — it needed no
 * translation code.
 *
 * What differs here is the auth (an API key, not OAuth) and, more surprisingly,
 * that **this** endpoint is the richer of the two: AI Studio serves a real Files
 * API and the Interactions surface, and Gemini Enterprise serves neither.
 */

import { FULL_CAPABILITIES, HelixError, isMultipartBody } from '../../core/index.js';
import type {
  Capabilities,
  DialectName,
  MultipartPart,
  WireRequest,
  WireResponse,
} from '../../core/index.js';
import { HttpTransport } from '../base.js';
import type { HttpTransportConfig } from '../base.js';
import { performRequest } from '../http.js';

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';

/** Uploads live outside the versioned surface, at their own path. */
const UPLOAD_PATH_PREFIX = '/upload/';

export interface GeminiTransportConfig extends HttpTransportConfig {
  apiKey: string;
}

export class GeminiTransport extends HttpTransport {
  readonly dialect: DialectName = 'gemini';
  /** Google AI Studio implements all four, files with a fixed 48 h retention. */
  readonly capabilities: Capabilities = FULL_CAPABILITIES;

  protected readonly provider = 'gemini';
  protected readonly baseUrl: string;

  private readonly apiKey: string;

  constructor(config: GeminiTransportConfig) {
    super(config);
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl ?? GEMINI_BASE_URL;
  }

  /**
   * Google accepts the API key either as `?key=` in the query or as an
   * `x-goog-api-key` header, and both work against every endpoint we target
   * (verified against llm-mock, which honours either).
   *
   * The header is used, for two reasons:
   *
   * 1. **A query parameter leaks.** It lands in access logs, proxy logs and
   *    browser history; a header generally does not.
   * 2. **The query already belongs to the dialect.** Gemini's streaming route
   *    carries `?alt=sse`, so writing auth there would mean merging query maps and
   *    risking a clash. Staying out of it keeps the two layers disjoint.
   */
  prepare(req: WireRequest): Promise<WireRequest> {
    return Promise.resolve(
      this.withHeaders(req, { 'x-goog-api-key': this.apiKey }),
    );
  }

  /**
   * Sends a request, performing the resumable upload exchange when it is one.
   *
   * ## Why this is here
   *
   * Gemini's Files API **rejects plain multipart** — verified against a live
   * server, which answers `Missing or unsupported X-Goog-Upload-Command`. An upload
   * is two HTTP requests:
   *
   * ```
   * 1. POST /upload/v1beta/files   X-Goog-Upload-Command: start  + JSON metadata
   *    → responds with  x-goog-upload-url: …
   * 2. POST <that url>             X-Goog-Upload-Command: upload, finalize + bytes
   *    → responds with  { file: {…} }
   * ```
   *
   * But `encodeRequest` returns **one** `WireRequest`, so neither layer can do this
   * alone. It lives in the transport because the `X-Goog-Upload-*` headers are
   * delivery mechanics, not API semantics — the same reason Gemini Enterprise
   * uses Cloud Storage for the identical dialect.
   *
   * The cost is that this reads the body, which `transport.ts` states it does not.
   * That is the second such exception after Azure, and it is deliberate: **if a
   * third appears, the contract should grow multi-step operations instead of
   * collecting exceptions.**
   */
  override async send(req: WireRequest): Promise<WireResponse> {
    // Only when the file arrives as data. A proxy forwards an envelope whose
    // upload protocol the client already wrote, and redoing the exchange here
    // would overwrite the client's own `x-goog-upload-*` headers.
    if (!req.path.startsWith(UPLOAD_PATH_PREFIX) || !isMultipartBody(req.body)) {
      return super.send(req);
    }
    return this.resumableUpload(req);
  }

  private async resumableUpload(req: WireRequest): Promise<WireResponse> {
    const file = uploadPartOf(req.body);

    const bytes =
      typeof file.value === 'string'
        ? new TextEncoder().encode(file.value)
        : file.value;
    const mimeType = file.contentType ?? 'application/octet-stream';

    // ── 1. start ──
    const start = await super.send({
      ...req,
      headers: {
        ...req.headers,
        'content-type': 'application/json',
        'x-goog-upload-protocol': 'resumable',
        'x-goog-upload-command': 'start',
        'x-goog-upload-header-content-length': String(bytes.byteLength),
        'x-goog-upload-header-content-type': mimeType,
      },
      // **camelCase, not snake_case.** Google's own curl examples show
      // `display_name`, and this endpoint accepts it without complaint — then
      // silently names the file `upload` instead. Verified against a live server:
      // only `displayName` preserves the name, which also matches the casing every
      // response uses.
      body: { file: { displayName: file.filename ?? 'file' } },
    });

    if (start.status >= 400) return start;

    const uploadUrl = start.headers?.['x-goog-upload-url'];
    if (uploadUrl === undefined || uploadUrl === '') {
      throw new HelixError({
        category: 'server_error',
        message:
          'Gemini accepted the upload start but returned no x-goog-upload-url.',
        provider: this.provider,
        meta: { headers: start.headers as unknown as Record<string, unknown> },
      });
    }

    // ── 2. upload and finalise ──
    // `performRequest` is called directly rather than through `send`, because the
    // upload URL is absolute and must not be resolved against the base URL. The
    // `path` field is carried only to satisfy `WireRequest`; it is unused here.
    return performRequest(
      preserveScheme(uploadUrl, this.baseUrl),
      {
        method: 'POST',
        path: uploadUrl,
        headers: {
          'x-goog-api-key': this.apiKey,
          'content-length': String(bytes.byteLength),
          'x-goog-upload-offset': '0',
          // The comma-separated form Google's protocol expects for a
          // single-chunk upload.
          'x-goog-upload-command': 'upload, finalize',
        },
        body: bytes,
      },
      this.performOptions(),
    );
  }
}

function uploadPartOf(body: unknown): MultipartPart {
  if (!isMultipartBody(body)) {
    throw new HelixError({
      category: 'invalid_request',
      message: 'A Gemini file upload requires a multipart body.',
      provider: 'gemini',
    });
  }
  const file = body.parts.find((part) => part.name === 'file');
  if (!file) {
    throw new HelixError({
      category: 'invalid_request',
      message: "Missing required multipart field: 'file'.",
      provider: 'gemini',
    });
  }
  return file;
}

/**
 * Keeps the upload URL on the same scheme as the endpoint.
 *
 * A server behind TLS termination can report an `http://` upload URL because it
 * does not know it is being fronted — our own mock does exactly that. Following it
 * would downgrade the connection and send the file, and the credentials, in
 * clear.
 */
function preserveScheme(url: string, baseUrl: string): string {
  if (!baseUrl.startsWith('https://') || !url.startsWith('http://')) return url;
  return `https://${url.slice('http://'.length)}`;
}
