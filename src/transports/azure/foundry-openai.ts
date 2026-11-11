/**
 * The OpenAI door of a Microsoft Foundry resource — the `openai` dialect behind
 * an Azure address, for the second time.
 *
 * A Foundry resource serves the OpenAI wire format through two doors, and this is
 * the newer one: the **v1 route**, GA since August 2025 and the one Microsoft
 * recommends. It is the OpenAI API verbatim — no `api-version`, no deployment in
 * the path, model in the body — which is what makes this transport a prefix and
 * nothing more:
 *
 *   OpenAI    POST https://api.openai.com/v1/chat/completions
 *   Foundry   POST https://{resource}.services.ai.azure.com/openai/v1/chat/completions
 *
 * `AzureTransport` is the older door, the **deployments API**, where the
 * deployment name lives in the path and every endpoint needs its own rewrite.
 * That design can never forward a path it does not know; this one forwards any
 * path, which is the property a pass-through proxy needs.
 *
 * ---
 *
 * ## What the door serves
 *
 * Every model in the Foundry catalogue that is not Claude: OpenAI's own, Grok,
 * DeepSeek, Llama, Mistral, MAI. `body.model` is a **deployment name**, which
 * defaults to the model id but can be anything the portal was told. The
 * transport never reads it.
 *
 * The door is served by the `services.ai.azure.com` host of a Foundry resource
 * and by the `openai.azure.com` host of a classic Azure OpenAI resource alike.
 * Either address works here; the name says "Foundry" because that is what
 * Microsoft calls the product the route belongs to.
 *
 * ## Authentication
 *
 * Two credential families, one of which must be chosen:
 *
 * - A **key** goes in `api-key`, Azure's own header. Microsoft also accepts the
 *   key as `Authorization: Bearer` on this route; the native header is used
 *   because it stays unambiguous once a resource has local auth disabled.
 * - **Microsoft Entra ID** goes in `Authorization: Bearer`, minted by
 *   `AzureAuth` for the `https://ai.azure.com/.default` scope — the Foundry
 *   audience, the same one `FoundryAnthropicTransport` uses and the one
 *   Microsoft's v1 samples mint for, on either host. The older Azure OpenAI
 *   audience (`https://cognitiveservices.azure.com/.default`, what
 *   `AzureTransport` uses) is one `scope` away.
 *
 * A key *and* an Entra credential together is refused in the constructor; a
 * config with neither is the managed identity path. The rule and its reasons
 * are in `foundry-anthropic.ts`, which this file mirrors line for line where it
 * can.
 */

import { FULL_CAPABILITIES, HelixError } from '../../core/index.js';
import type { Capabilities, DialectName, WireRequest } from '../../core/index.js';
import { HttpTransport } from '../base.js';
import type { HttpTransportConfig } from '../base.js';
import { AzureAuth, resolveCredential, stripCredentials } from './auth.js';
import type { AzureAuthConfig } from './auth.js';

export interface FoundryOpenAITransportConfig extends HttpTransportConfig, AzureAuthConfig {
  /**
   * The resource key, sent as `api-key`. Leave it out to authenticate with
   * Microsoft Entra ID through the `AzureAuthConfig` fields.
   */
  apiKey?: string;
  /**
   * The Foundry resource name, as in `https://{resource}.services.ai.azure.com`.
   * Mutually exclusive with `baseUrl`.
   */
  resource?: string;
  /**
   * The resource origin, for a classic `openai.azure.com` host, a custom domain
   * or a mock: `https://my-resource.openai.azure.com`. A trailing `/openai` or
   * `/openai/v1`, the forms the portal and the OpenAI SDK docs show, is accepted
   * and dropped, because the transport adds that prefix itself.
   */
  baseUrl?: string;
}

const FOUNDRY_HOST_SUFFIX = '.services.ai.azure.com';

/** The audience Foundry's data plane checks an Entra token against. */
export const FOUNDRY_SCOPE = 'https://ai.azure.com/.default';

export class FoundryOpenAITransport extends HttpTransport {
  /** Same dialect as OpenAI proper and `AzureTransport`; only the address differs. */
  readonly dialect: DialectName = 'openai';
  /**
   * Everything, and truthfully so: this route serves `/v1/models`, the Files
   * API and stored responses (`/v1/responses/{id}`), unlike the deployments
   * door where `responseState` was a promise the rewrite could not keep.
   */
  readonly capabilities: Capabilities = FULL_CAPABILITIES;

  protected readonly provider = 'foundry';
  protected readonly baseUrl: string;

  /** Exactly one of these two is set — the constructor sees to it. */
  private readonly apiKey?: string;
  private readonly auth?: AzureAuth;

  constructor(config: FoundryOpenAITransportConfig) {
    super(config);
    this.baseUrl = resolveOrigin(config);

    const credential = resolveCredential(config, 'FoundryOpenAITransport', 'foundry');
    if (credential.kind === 'key') {
      this.apiKey = credential.apiKey;
    } else {
      this.auth = new AzureAuth({ ...credential.auth, scope: config.scope ?? FOUNDRY_SCOPE });
    }
  }

  /**
   * Prefixes the dialect's path with `/openai` and swaps the credential.
   *
   * The path is otherwise untouched — `/v1/chat/completions` becomes
   * `/openai/v1/chat/completions`, and so does any path the dialect has no
   * operation for, which is the point. Every credential header a proxied client
   * may have sent is removed first, so a client's key never travels on.
   */
  async prepare(req: WireRequest): Promise<WireRequest> {
    const headers = stripCredentials(req.headers);

    return this.withHeaders(
      { ...req, headers, path: `/openai${req.path.startsWith('/') ? '' : '/'}${req.path}` },
      await this.credentialHeader(),
    );
  }

  private async credentialHeader(): Promise<Record<string, string>> {
    if (this.apiKey !== undefined) return { 'api-key': this.apiKey };
    // `auth` is set whenever `apiKey` is not; the constructor guarantees it.
    return { authorization: `Bearer ${await (this.auth as AzureAuth).token()}` };
  }
}

/**
 * The origin requests go to, from exactly one of `resource` and `baseUrl`.
 *
 * Throws rather than picking one, because a caller who passed both has two ideas
 * of where the resource is and the transport cannot know which is stale.
 */
function resolveOrigin(config: FoundryOpenAITransportConfig): string {
  const { resource, baseUrl } = config;

  if (resource !== undefined && baseUrl !== undefined) {
    throw new HelixError({
      category: 'invalid_request',
      message: 'FoundryOpenAITransport takes `resource` or `baseUrl`, not both.',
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
    // `…/openai/v1` and `…/openai` are the forms the portal and the SDK docs
    // show; the prefix is re-added per request, so it must not be here twice.
    return baseUrl.replace(/\/+$/, '').replace(/\/openai(\/v1)?$/, '');
  }
  throw new HelixError({
    category: 'invalid_request',
    message: 'FoundryOpenAITransport needs `resource` or `baseUrl`.',
    provider: 'foundry',
  });
}
