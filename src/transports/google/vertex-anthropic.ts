/**
 * Claude on Vertex AI — the third endpoint that speaks the `anthropic` dialect.
 *
 * Google's name for it is "Claude Models on Google Cloud (Google managed)": the
 * same publisher-model endpoints Gemini Enterprise uses, with `anthropic` as the
 * publisher. Same hosts, same OAuth, same project-scoped prefix — all of which
 * this transport shares with `GeminiEnterpriseTransport` through `endpoint.ts`.
 *
 *   dialect     POST /v1/models/{m}:rawPredict
 *   Vertex      POST /v1/projects/{p}/locations/{l}/publishers/anthropic/models/{m}:rawPredict
 *
 * ## Why the transport reads no body
 *
 * Vertex changes the request body — `model` out, `anthropic_version` in, the
 * verb instead of `stream` — and that is exactly the kind of work a transport
 * must not do. So it is done one layer down, by the dialect's `anthropic.vertex`
 * surface, which emits a path with the model and the verb already in it. What is
 * left for this transport is the same as for Gemini Enterprise: carry the
 * `/models/{m}:verb` tail over to the publisher prefix, untouched.
 *
 * That makes the surface **required**: a request encoded on the default
 * `anthropic.messages` surface arrives here as `/v1/messages`, which Vertex does
 * not serve. It is refused with the fix in the message rather than forwarded to
 * a 404 that would look like a routing bug.
 *
 * ## What the endpoint does not serve
 *
 * Google documents no Models API, no Files API and no Message Batches for Claude
 * on Vertex, so `models` and `files` are `false` and those routes are refused
 * before any bytes leave. `responseState` is `false` as on every Messages
 * endpoint: nothing is stored.
 */

import { FULL_CAPABILITIES, HelixError } from '../../core/index.js';
import type { Capabilities, DialectName, WireRequest } from '../../core/index.js';
import { HttpTransport } from '../base.js';
import type { HttpTransportConfig } from '../base.js';
import { GoogleAuth } from './auth.js';
import type { GoogleAuthConfig } from './auth.js';
import { hostFor, publisherPath } from './endpoint.js';

export interface VertexAnthropicTransportConfig
  extends HttpTransportConfig,
    GoogleAuthConfig {
  /** The Google Cloud project that will be billed. */
  projectId: string;
  /**
   * `global` (recommended by both Google and Anthropic), a multi-region (`us`,
   * `eu`) or a region (`us-east5`). Picks the host unless `baseUrl` overrides it.
   * Regional endpoints serve Claude Sonnet 4.6 and earlier only.
   */
  location: string;
  /** Vertex's own API version in the path. Defaults to `v1`. */
  apiVersion?: string;
}

const PUBLISHER = 'anthropic';
const DEFAULT_API_VERSION = 'v1';

/** `/v1/models/{m}:verb` — the only path family the Vertex surface emits. */
const VERTEX_ROUTE = /^\/v\d+[a-z]*\d*\/models\/[^/]+:(rawPredict|streamRawPredict)$/;

export class VertexAnthropicTransport extends HttpTransport {
  readonly dialect: DialectName = 'anthropic';
  readonly capabilities: Capabilities = {
    ...FULL_CAPABILITIES,
    models: false,
    files: false,
    responseState: false,
  };

  protected readonly provider = 'vertex-anthropic';
  protected readonly baseUrl: string;

  private readonly prefix: string;
  private readonly auth: GoogleAuth;

  constructor(config: VertexAnthropicTransportConfig) {
    super(config);
    // A trailing slash would produce `…googleapis.com//v1/…`.
    this.baseUrl = (config.baseUrl ?? hostFor(config.location)).replace(/\/+$/, '');
    this.prefix = publisherPath({
      apiVersion: config.apiVersion ?? DEFAULT_API_VERSION,
      projectId: config.projectId,
      location: config.location,
      publisher: PUBLISHER,
    });

    this.auth = new GoogleAuth({
      ...(config.credentials !== undefined && { credentials: config.credentials }),
      ...(config.accessToken !== undefined && { accessToken: config.accessToken }),
      ...(config.getAccessToken !== undefined && {
        getAccessToken: config.getAccessToken,
      }),
      ...(config.scopes !== undefined && { scopes: config.scopes }),
      // Threaded through so a unit test dies on the API call, not the token call.
      ...(config.fetchImpl !== undefined && { fetchImpl: config.fetchImpl }),
    });
  }

  /**
   * Authenticates and re-addresses.
   *
   * Any `authorization`, `x-api-key` or `anthropic-version` on the envelope is
   * dropped: the first two because a client's credential never travels on, the
   * third because on this surface the version is a body field and the header
   * would be a leftover from the default surface.
   */
  async prepare(req: WireRequest): Promise<WireRequest> {
    const path = req.path.split('?')[0] ?? '';
    if (!VERTEX_ROUTE.test(path)) throw this.refuse(path);

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      const key = name.toLowerCase();
      if (key === 'authorization' || key === 'x-api-key' || key === 'anthropic-version') continue;
      headers[key] = value;
    }

    // `/v1/models/{m}:verb` → `{prefix}/models/{m}:verb`, verb and all. The
    // version segment is the dialect's; Vertex's own is already in the prefix.
    const tail = req.path.replace(/^\/v\d+[a-z]*\d*/, '');

    return this.withHeaders(
      { ...req, headers, path: `${this.prefix}${tail}` },
      { authorization: `Bearer ${await this.auth.token()}` },
    );
  }

  /** Names the fix: the surface for a Messages path, the gap for the rest. */
  private refuse(path: string): HelixError {
    const bare = path.replace(/^\/v\d+[a-z]*\d*/, '');
    const message = bare === '/messages'
      ? 'Claude on Vertex AI does not serve /v1/messages. Set ' +
        "`encodeOptions: { surface: 'anthropic.vertex' }` on the Helix instance, " +
        'which moves the model into the URL and the version into the body.'
      : bare === '/models' || bare.startsWith('/models/')
        ? 'Claude on Vertex AI has no Models API; `capabilities.models` is false.'
        : bare === '/files' || bare.startsWith('/files/')
          ? 'Claude on Vertex AI has no Files API; `capabilities.files` is false. ' +
            'Send the file inline as a base64 input part.'
          : `Claude on Vertex AI does not serve ${path}.`;

    return new HelixError({
      category: 'invalid_request',
      message,
      provider: this.provider,
    });
  }
}
