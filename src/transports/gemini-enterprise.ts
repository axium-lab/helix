/**
 * Google Gemini Enterprise — the product formerly called Vertex AI.
 *
 * Google is retiring the old name, and its own service already says so: a 404
 * from this endpoint points at `docs.cloud.google.com/gemini-enterprise-agent-platform/`.
 * The hosts still read `aiplatform.googleapis.com`, which is why the URLs below
 * look nothing like the name.
 *
 * The second proof of the axis split, and a cleaner one than Azure. It is **not a
 * different format** — it answers `generateContent` byte-identically to Google AI
 * Studio. It is a different address, with different auth, and it needed no
 * translation code: the `gemini` dialect reaches it unchanged.
 *
 * Where Azure had to reach into `body.model` to build its URL, this one does not,
 * because the `gemini` dialect already puts the model in the path. So it rewrites
 * paths without reading a single body — exactly the outcome `transport.ts` was
 * asking for when it warned that a third body-reading exception should grow the
 * contract instead.
 *
 *   AI Studio   POST /v1beta/models/{m}:generateContent
 *   Enterprise  POST /v1/projects/{p}/locations/{l}/publishers/google/models/{m}:generateContent
 *
 * ---
 *
 * ## What this endpoint does not have
 *
 * Two surfaces AI Studio serves are absent here, and both answer 404 rather than
 * anything a decoder could interpret, so they are refused in `prepare()` with a
 * message that says what to do instead:
 *
 * - **The Files API.** There is none. Files live in Cloud Storage and are
 *   referenced by `gs://` URI — see `gemini-enterprise-files.ts`, and note that
 *   the dialect already maps `file_id` ⇄ `fileUri`, so a `gs://` URI works as a
 *   `file_id` with no configuration at all.
 * - **The Interactions surface.** `responses.get`, `.cancel` and `.delete` have
 *   nowhere to go, hence `responseState: false`.
 */

import { FULL_CAPABILITIES, HelixError } from '../core/index.js';
import type {
  Capabilities,
  DialectName,
  WireRequest,
  WireResponse,
} from '../core/index.js';
import { HttpTransport } from './base.js';
import type { HttpTransportConfig } from './base.js';
import { GoogleAuth } from './google-auth.js';
import type { GoogleAuthConfig } from './google-auth.js';
import { GeminiEnterpriseFiles } from './gemini-enterprise-files.js';

export interface GeminiEnterpriseTransportConfig
  extends HttpTransportConfig,
    GoogleAuthConfig {
  /** The Google Cloud project that will be billed. */
  projectId: string;
  /**
   * A region (`us-central1`, `europe-west4`), a multi-region (`us`, `eu`) or
   * `global`. Each of the three is served on a differently shaped host.
   */
  location: string;
  /**
   * Whose models to reach.
   *
   * Gemini Enterprise's Model Garden serves more than Google's own —
   * `publishers/meta/models/llama-…`, `publishers/anthropic/models/claude-…`.
   * One transport is pinned to one publisher, the same trade-off as Azure's
   * `deployment`: routing across publishers per request would mean reading the
   * body, which is the thing this transport exists to demonstrate is avoidable.
   */
  publisher?: string;
  /** Gemini Enterprise's own API version, unrelated to the dialect's `v1beta`. */
  apiVersion?: string;
  /**
   * A Cloud Storage location, `gs://bucket` or `gs://bucket/prefix`.
   *
   * Set it to enable `files.*`; leave it unset and `capabilities.files` is
   * `false`. Requires the optional `@google-cloud/storage` dependency.
   */
  bucketUri?: string;
}

const DEFAULT_PUBLISHER = 'google';
const DEFAULT_API_VERSION = 'v1';

/**
 * The multi-region locations, which get a host of their own shape.
 *
 * `us` and `eu` today; Google's own SDK keeps the same closed set. They are not
 * regions and not `global` either — data stays within the continent, and the
 * endpoint says so in its name (`rep` for regional endpoint).
 */
const MULTI_REGIONS = new Set(['us', 'eu']);

/**
 * The model catalogue is pinned to `v1beta1`, on purpose.
 *
 * Verified against live Gemini Enterprise (2026-08-15), `us-central1`:
 *
 *   GET /v1beta1/publishers/google/models        → 200
 *   GET /v1/publishers/google/models             → 404
 *   GET /v1/publishers/google/models/{m}         → 200
 *
 * So listing works on exactly one version while inference works on `v1`. This is
 * the same shape as Azure's `DEPLOYMENTS_API_VERSION` (ADR-0004) — one endpoint
 * decoupled from the configured version because the newer one 404s there — and it
 * gets the same treatment: pinned, and both routes put on the pinned version so
 * they cannot drift apart.
 *
 * Do not "modernise" this without checking against a live project.
 */
const MODELS_API_VERSION = 'v1beta1';

/** `v1`, `v1beta`, `v2alpha` — the same shape `resolveUrl` recognises. */
const VERSION_PREFIX = /^\/v\d+[a-z]*\d*(?=\/)/;

/** Google's custom-method separator, as in `resource:verb`. */
const VERB_SEPARATOR = ':';

export class GeminiEnterpriseTransport extends HttpTransport {
  /** The point of the exercise: same dialect, different address. */
  readonly dialect: DialectName = 'gemini';
  readonly capabilities: Capabilities;

  protected readonly provider = 'gemini-enterprise';
  protected readonly baseUrl: string;

  private readonly projectId: string;
  private readonly location: string;
  private readonly publisher: string;
  private readonly apiVersion: string;
  private readonly auth: GoogleAuth;
  private readonly files?: GeminiEnterpriseFiles;

  constructor(config: GeminiEnterpriseTransportConfig) {
    super(config);

    this.projectId = config.projectId;
    this.location = config.location;
    this.publisher = config.publisher ?? DEFAULT_PUBLISHER;
    this.apiVersion = config.apiVersion ?? DEFAULT_API_VERSION;
    // A trailing slash would produce `…googleapis.com//v1/…`.
    this.baseUrl = (config.baseUrl ?? hostFor(config.location)).replace(
      /\/+$/,
      '',
    );

    this.auth = new GoogleAuth({
      ...(config.credentials !== undefined && { credentials: config.credentials }),
      ...(config.accessToken !== undefined && { accessToken: config.accessToken }),
      ...(config.getAccessToken !== undefined && {
        getAccessToken: config.getAccessToken,
      }),
      ...(config.scopes !== undefined && { scopes: config.scopes }),
      // Must be threaded through, or a unit test dies on the token call rather
      // than the API call — and `tests/setup/no-network.ts` makes that fatal.
      ...(config.fetchImpl !== undefined && { fetchImpl: config.fetchImpl }),
    });

    if (config.bucketUri !== undefined) {
      this.files = new GeminiEnterpriseFiles({
        bucketUri: config.bucketUri,
        auth: this.auth,
        ...(config.credentials !== undefined && {
          credentials: config.credentials,
        }),
        projectId: config.projectId,
      });
    }

    this.capabilities = {
      ...FULL_CAPABILITIES,
      files: this.files !== undefined,
      // No Interactions surface here, so nothing is fetchable after the fact.
      responseState: false,
    };
  }

  /**
   * Authenticates and re-addresses.
   *
   * Bearer only — unlike Google AI Studio, which takes an API key and where this
   * package deliberately chose the header over `?key=`, this one offers no
   * choice.
   */
  async prepare(req: WireRequest): Promise<WireRequest> {
    const wire = this.rewrite(req);
    return this.withHeaders(wire, {
      authorization: `Bearer ${await this.auth.token()}`,
    });
  }

  /** Routes file operations to Cloud Storage; everything else goes over HTTP. */
  override async send(req: WireRequest): Promise<WireResponse> {
    if (isFileRoute(req.path)) return this.filesOrThrow().handle(req);
    return super.send(req);
  }

  private filesOrThrow(): GeminiEnterpriseFiles {
    if (this.files) return this.files;
    throw new HelixError({
      category: 'invalid_request',
      message:
        'Gemini Enterprise has no Files API. Set `bucketUri` (for example ' +
        '"gs://my-bucket/uploads") to back files with Cloud Storage, or skip ' +
        'the upload entirely and pass a "gs://bucket/object" URI as `file_id` ' +
        'in an input part — the gemini dialect maps it straight to `fileUri`.',
      provider: this.provider,
    });
  }

  /**
   * Maps a `gemini`-shaped path onto Gemini Enterprise's layout.
   *
   * The split that matters, and it is semantic rather than cosmetic: **inference
   * is billed to a project in a region; the model catalogue is global.** So
   * `:generateContent` is addressed under `projects/{p}/locations/{l}` and the
   * model routes are not — confirmed live, where the project-qualified catalogue
   * 404s on both versions.
   *
   * The two are told apart by the presence of a `:verb` suffix, which is exactly
   * what distinguishes an operation from a resource in Google's own API style.
   *
   * An unrecognised path passes through untouched, for the reason `azure.ts`
   * gives: a wrong rewrite produces a 404 that looks like a bug in the caller's
   * code, while an unrewritten path fails in a way that points here.
   */
  private rewrite(req: WireRequest): WireRequest {
    const path = req.path.replace(VERSION_PREFIX, '');

    if (path.startsWith('/interactions')) {
      throw new HelixError({
        category: 'invalid_request',
        message:
          'Gemini Enterprise does not serve the Interactions API, so stored ' +
          'responses (`responses.get`, `.cancel`, `.delete`) are unavailable. ' +
          'Unset `encodeOptions.surface`, or use GeminiTransport for AI Studio.',
        provider: this.provider,
      });
    }

    if (path === '/models') {
      return { ...req, path: `${this.catalogue()}/models` };
    }

    if (path.startsWith('/models/')) {
      // Carried over whole, `:verb` suffix included. Rewriting by matching known
      // verb names would silently drop any verb added later — `:countTokens`,
      // `:embedContent` — and the model id is already bare here.
      const rest = path.slice('/models/'.length);
      const base = rest.includes(VERB_SEPARATOR)
        ? this.inference()
        : this.catalogue();
      return { ...req, path: `${base}/models/${rest}` };
    }

    return req;
  }

  /**
   * Where generation happens:
   * `/{apiVersion}/projects/{project}/locations/{location}/publishers/{publisher}`
   *
   * Note that `global` and the multi-regions keep their path segment even
   * though the host is built another way. Two independent rules; collapsing
   * them is the obvious bug, so they are written apart.
   */
  private inference(): string {
    return (
      `/${this.apiVersion}/projects/${this.projectId}` +
      `/locations/${this.location}/publishers/${this.publisher}`
    );
  }

  /** Where models are enumerated: global, and on its own pinned version. */
  private catalogue(): string {
    return `/${MODELS_API_VERSION}/publishers/${this.publisher}`;
  }
}

/**
 * The host the location is served on — three shapes, not two variations of one.
 *
 *   global          https://aiplatform.googleapis.com
 *   us, eu          https://aiplatform.{location}.rep.googleapis.com
 *   us-central1, …  https://{location}-aiplatform.googleapis.com
 *
 * Written as three returns because they share no structure: the multi-region
 * host puts the location in a label of its own, on a different domain, and a
 * location that falls through to the last line while belonging on another builds
 * a name that `*.googleapis.com` resolves anyway — so the request reaches Google
 * and comes back as an HTML 404 rather than as a DNS failure.
 *
 * An explicit `baseUrl` always wins over this, which is how the mock is reached.
 */
function hostFor(location: string): string {
  if (location === 'global') return 'https://aiplatform.googleapis.com';

  if (MULTI_REGIONS.has(location)) {
    return `https://aiplatform.${location}.rep.googleapis.com`;
  }

  return `https://${location}-aiplatform.googleapis.com`;
}

/** Both the upload path and the versioned file routes the dialect can emit. */
function isFileRoute(path: string): boolean {
  const withoutQuery = path.split('?')[0] ?? '';
  return (
    withoutQuery.startsWith('/upload/') ||
    withoutQuery.replace(VERSION_PREFIX, '').startsWith('/files')
  );
}
