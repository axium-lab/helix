/**
 * Claude in Microsoft Foundry — the second endpoint that speaks the `anthropic`
 * dialect.
 *
 * A Foundry resource serves several doors, and this is the one under
 * `/anthropic`. It is the Messages API verbatim: same body, same
 * `anthropic-version` header, same SSE events. What differs is the address, the
 * credential, and what the resource does *not* serve — which is why this is its
 * own transport and not a `dialect` switch on `AzureTransport`: a transport answers
 * `dialect` with one value, and the two Azure doors need different ones.
 *
 *   Anthropic   POST https://api.anthropic.com/v1/messages
 *   Foundry     POST https://{resource}.services.ai.azure.com/anthropic/v1/messages
 *
 * ---
 *
 * ## What the door does not serve
 *
 * Microsoft documents three gaps that land on `capabilities`:
 *
 * - **No Models API**, on any deployment. `models: false`, and `test.connection()`
 *   — which lists models — answers `false` here even when the key works.
 * - **No Files API on deployments hosted on Azure.** Deployments hosted on
 *   Anthropic have it. The caller knows which one they created, so `hosting`
 *   says so and `files` follows it — the same arrangement as Gemini Enterprise's
 *   bucket: a capability that comes from configuration, not from the wire.
 * - **No Message Batches** and no Admin API, neither of which Helix covers.
 *
 * ## Deployments
 *
 * `body.model` is a **deployment name**, which defaults to the model id but can be
 * anything the portal was told. The transport never reads it: Foundry takes it
 * from the body, where the dialect put it, so there is no exception to the
 * "a transport does not inspect payloads" invariant here — unlike `AzureTransport`.
 *
 * ## Authentication
 *
 * Two credential families, one of which must be chosen:
 *
 * - A **key** goes in `x-api-key`. Microsoft also accepts `api-key`; this one is
 *   the header Anthropic's own wire uses, and the one llm-mock understands.
 * - **Microsoft Entra ID** goes in `Authorization: Bearer`, minted by
 *   `AzureAuth` for the `https://ai.azure.com/.default` scope: a static
 *   `accessToken`, a `getAccessToken` callback, a service principal in
 *   `credentials`, or — nothing configured — the host's managed identity.
 *
 * A key *and* an Entra credential together is refused in the constructor, for
 * the same reason `resource` and `baseUrl` together is: two ideas of how to get
 * in, and the transport cannot know which is the stale one. A config with
 * neither is **not** an error — it is the managed identity path, as on Vertex.
 */

import { FULL_CAPABILITIES, HelixError } from '../../core/index.js';
import type { Capabilities, DialectName, WireRequest } from '../../core/index.js';
import { HttpTransport } from '../base.js';
import type { HttpTransportConfig } from '../base.js';
import { AzureAuth, resolveCredential, stripCredentials } from './auth.js';
import type { AzureAuthConfig } from './auth.js';

/**
 * Where inference runs for a deployment, chosen in the Foundry portal.
 *
 * Microsoft's default is `azure`; it is also the one with fewer features, so it is
 * the default here — a wrong `files: true` would surface as a 400 from the
 * provider, a wrong `files: false` as a `HelixError` before any bytes leave.
 */
export type FoundryHosting = 'azure' | 'anthropic';

export interface FoundryAnthropicTransportConfig
  extends HttpTransportConfig,
    AzureAuthConfig {
  /**
   * The key from the deployment's Details tab, sent as `x-api-key`. Leave it out
   * to authenticate with Microsoft Entra ID through the `AzureAuthConfig` fields.
   */
  apiKey?: string;
  /**
   * The Foundry resource name, as in `https://{resource}.services.ai.azure.com`.
   * Mutually exclusive with `baseUrl`, mirroring Anthropic's Foundry SDK.
   */
  resource?: string;
  /**
   * The resource origin, for a custom domain or a mock:
   * `https://my-resource.services.ai.azure.com`. A trailing `/anthropic`, the
   * form the official SDK documents as its `base_url`, is accepted and dropped,
   * because the transport adds that prefix itself.
   */
  baseUrl?: string;
  /** Which hosting option the deployment uses. Decides `capabilities.files`. */
  hosting?: FoundryHosting;
  /**
   * Overrides the `anthropic-version` the dialect wrote. See
   * `AnthropicTransportConfig.apiVersion` for why the dialect emits `2023-06-01`.
   */
  apiVersion?: string;
  /** `anthropic-beta` flags, joined with commas. */
  betas?: string[];
}

const FOUNDRY_HOST_SUFFIX = '.services.ai.azure.com';

/** The audience Foundry's data plane checks an Entra token against. */
export const FOUNDRY_SCOPE = 'https://ai.azure.com/.default';

export class FoundryAnthropicTransport extends HttpTransport {
  readonly dialect: DialectName = 'anthropic';
  readonly capabilities: Capabilities;

  protected readonly provider = 'foundry';
  protected readonly baseUrl: string;

  /** Exactly one of these two is set — the constructor sees to it. */
  private readonly apiKey?: string;
  private readonly auth?: AzureAuth;

  private readonly apiVersion?: string;
  private readonly betas?: string;

  constructor(config: FoundryAnthropicTransportConfig) {
    super(config);
    this.baseUrl = resolveOrigin(config);
    this.capabilities = {
      ...FULL_CAPABILITIES,
      models: false,
      responseState: false,
      files: (config.hosting ?? 'azure') === 'anthropic',
    };
    if (config.apiVersion !== undefined) this.apiVersion = config.apiVersion;
    if (config.betas !== undefined && config.betas.length > 0) {
      this.betas = config.betas.join(',');
    }

    const credential = resolveCredential(config, 'FoundryAnthropicTransport', 'foundry');
    if (credential.kind === 'key') {
      this.apiKey = credential.apiKey;
    } else {
      this.auth = new AzureAuth({ ...credential.auth, scope: config.scope ?? FOUNDRY_SCOPE });
    }
  }

  /**
   * Prefixes the dialect's path with `/anthropic` and swaps the credential.
   *
   * Every credential header a proxied client may have sent is removed first —
   * `authorization`, `x-api-key` and Azure's own `api-key` — so a client's key
   * never travels on to the resource.
   *
   * A file operation on a deployment hosted on Azure is refused here, before any
   * bytes leave: Microsoft answers it with a 400 by design, and a `HelixError`
   * that names the hosting option is a better clue than the provider's.
   */
  async prepare(req: WireRequest): Promise<WireRequest> {
    if (!this.capabilities.files && isFileRoute(req.path)) {
      throw new HelixError({
        category: 'invalid_request',
        message:
          'Claude in Microsoft Foundry serves no Files API on deployments hosted ' +
          'on Azure. Set `hosting: "anthropic"` if the deployment is hosted on ' +
          'Anthropic, or send the file inline as a base64 input part.',
        provider: this.provider,
      });
    }

    const headers = stripCredentials(req.headers);

    return this.withHeaders(
      { ...req, headers, path: `/anthropic${req.path.startsWith('/') ? '' : '/'}${req.path}` },
      {
        ...(await this.credentialHeader()),
        ...(this.apiVersion !== undefined && { 'anthropic-version': this.apiVersion }),
        ...(this.betas !== undefined && { 'anthropic-beta': this.betas }),
      },
    );
  }

  private async credentialHeader(): Promise<Record<string, string>> {
    if (this.apiKey !== undefined) return { 'x-api-key': this.apiKey };
    // `auth` is set whenever `apiKey` is not; the constructor guarantees it.
    return { authorization: `Bearer ${await (this.auth as AzureAuth).token()}` };
  }
}

/** `/v1/files` and anything under it — the routes the Files API owns. */
function isFileRoute(path: string): boolean {
  const p = path.split('?')[0] ?? '';
  return p === '/v1/files' || p.startsWith('/v1/files/');
}

/**
 * The origin requests go to, from exactly one of `resource` and `baseUrl`.
 *
 * Throws rather than picking one, because a caller who passed both has two ideas
 * of where the resource is and the transport cannot know which is stale.
 */
function resolveOrigin(config: FoundryAnthropicTransportConfig): string {
  const { resource, baseUrl } = config;

  if (resource !== undefined && baseUrl !== undefined) {
    throw new HelixError({
      category: 'invalid_request',
      message: 'FoundryAnthropicTransport takes `resource` or `baseUrl`, not both.',
      provider: 'foundry',
    });
  }
  if (resource !== undefined) {
    if (resource === '' || resource.includes('/') || resource.includes('.')) {
      throw new HelixError({
        category: 'invalid_request',
        message: `\`resource\` is the bare resource name, not a URL: got '${resource}'.`,
        provider: 'foundry',
      });
    }
    return `https://${resource}${FOUNDRY_HOST_SUFFIX}`;
  }
  if (baseUrl !== undefined && baseUrl !== '') {
    // `…/anthropic/v1` and `…/anthropic` are the forms the SDK and the portal
    // show; the prefix is re-added per request, so it must not be here twice.
    return baseUrl.replace(/\/+$/, '').replace(/\/anthropic(\/v1)?$/, '');
  }
  throw new HelixError({
    category: 'invalid_request',
    message: 'FoundryAnthropicTransport needs `resource` or `baseUrl`.',
    provider: 'foundry',
  });
}
