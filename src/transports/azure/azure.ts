/**
 * Azure OpenAI.
 *
 * The transport that justifies the whole axis split: Azure is **not a different
 * format**, it is a different address with different auth. It speaks the `openai`
 * dialect, so not one line of translation had to be written for it.
 *
 * What it does need is URL rewriting, because Azure's paths look nothing like
 * OpenAI's:
 *
 *   OpenAI   POST /v1/chat/completions              model in the body
 *   Azure    POST /openai/deployments/{d}/chat/completions?api-version=…
 *
 *   OpenAI   POST /v1/files
 *   Azure    POST /openai/files?api-version=…
 *
 * ---
 *
 * ## The one place a transport reads the body
 *
 * That `{d}` is a **deployment name**, and on Azure the deployment is what a caller
 * selects per request — it lives in `body.model`, since that is where the dialect
 * put it. So this transport parses the body, which every other one refuses to do
 * and which `transport.ts` states as an invariant.
 *
 * It is a deliberate exception, not an oversight, and the alternatives are worse:
 *
 * - **Putting the model in the path from the dialect** would mean the `openai`
 *   dialect knowing that one of its possible endpoints is Azure — pushing endpoint
 *   knowledge into the layer built to have none.
 * - **One transport per deployment** (via `deployment` below) works and is
 *   supported, but forbids routing across deployments on a shared instance, which
 *   is the normal Azure setup.
 *
 * It is also what OpenAI's own `AzureOpenAI` client does. Configure `deployment`
 * to avoid the body read entirely.
 */

import { FULL_CAPABILITIES } from '../../core/index.js';
import type { Capabilities, DialectName, WireRequest } from '../../core/index.js';
import { HttpTransport } from '../base.js';
import type { HttpTransportConfig } from '../base.js';
import { AzureAuth, resolveCredential, stripCredentials } from './auth.js';
import type { AzureAuthConfig } from './auth.js';

export interface AzureTransportConfig extends HttpTransportConfig, AzureAuthConfig {
  /**
   * The resource key, sent as `api-key`. Leave it out to authenticate with
   * Microsoft Entra ID through the `AzureAuthConfig` fields; see
   * `foundry-anthropic.ts` for the rule the two Azure transports share.
   */
  apiKey?: string;
  /** The resource endpoint: `https://my-resource.openai.azure.com`. */
  baseUrl: string;
  /** Applied to every request except model listing. See `DEPLOYMENTS_API_VERSION`. */
  apiVersion: string;
  /**
   * Pins every request to one deployment.
   *
   * When set, `body.model` is never read — which restores the invariant that a
   * transport does not inspect payloads. Leave it unset to route per request.
   */
  deployment?: string;
}

/**
 * Model listing is pinned to an old API version, on purpose.
 *
 * Carried over from v0.1 (ADR-0004): `/openai/deployments` returns **404** on newer
 * api-versions even when those versions are perfectly valid for inference. So this
 * one endpoint is deliberately decoupled from `config.apiVersion`.
 *
 * Do not "modernise" this without checking against a live resource.
 */
const DEPLOYMENTS_API_VERSION = '2023-03-15-preview';

/** The audience Azure OpenAI checks an Entra token against. */
export const AZURE_OPENAI_SCOPE = 'https://cognitiveservices.azure.com/.default';

export class AzureTransport extends HttpTransport {
  /** The point of the exercise: same dialect, different address. */
  readonly dialect: DialectName = 'openai';
  readonly capabilities: Capabilities = FULL_CAPABILITIES;

  protected readonly provider = 'azure';
  protected readonly baseUrl: string;

  /** Exactly one of these two is set — the constructor sees to it. */
  private readonly apiKey?: string;
  private readonly auth?: AzureAuth;

  private readonly apiVersion: string;
  private readonly deployment?: string;

  constructor(config: AzureTransportConfig) {
    super(config);
    // A trailing slash would produce `…azure.com//openai/…`.
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiVersion = config.apiVersion;
    if (config.deployment !== undefined) this.deployment = config.deployment;

    const credential = resolveCredential(config, 'AzureTransport', 'azure');
    if (credential.kind === 'key') {
      this.apiKey = credential.apiKey;
    } else {
      this.auth = new AzureAuth({ ...credential.auth, scope: config.scope ?? AZURE_OPENAI_SCOPE });
    }
  }

  /**
   * Re-addresses and swaps the credential.
   *
   * A key goes in `api-key`, Azure's own header; an Entra token in
   * `Authorization: Bearer`. Whichever it is, any credential the client sent on
   * the envelope is dropped first, so a proxied caller's key never travels on.
   */
  async prepare(req: WireRequest): Promise<WireRequest> {
    const { wire, apiVersion } = this.rewrite({ ...req, headers: stripCredentials(req.headers) });

    return this.withHeaders(
      { ...wire, query: { ...wire.query, 'api-version': apiVersion } },
      await this.credentialHeader(),
    );
  }

  private async credentialHeader(): Promise<Record<string, string>> {
    if (this.apiKey !== undefined) return { 'api-key': this.apiKey };
    // `auth` is set whenever `apiKey` is not; the constructor guarantees it.
    return { authorization: `Bearer ${await (this.auth as AzureAuth).token()}` };
  }

  /**
   * Maps an OpenAI-shaped path onto Azure's layout, and picks the api-version.
   *
   * The two decisions are made together because only this function knows which
   * case it is handling. Inferring the version afterwards from the rewritten path
   * looks tempting and is wrong: `/openai/deployments/{d}/chat/completions` and
   * `/openai/deployments` share a prefix, so a `startsWith` check pins inference
   * to the listing version too.
   *
   * An unrecognised path passes through untouched rather than being guessed at: a
   * wrong rewrite produces a 404 that looks like a bug in the caller's code, while
   * an unrewritten path fails in a way that points here.
   */
  private rewrite(req: WireRequest): { wire: WireRequest; apiVersion: string } {
    const path = stripVersion(req.path);
    const inference = (wire: WireRequest) => ({
      wire,
      apiVersion: this.apiVersion,
    });

    if (path === '/chat/completions') {
      return inference({
        ...req,
        path: `/openai/deployments/${this.deploymentFor(req)}/chat/completions`,
      });
    }

    // The responses surface takes no deployment in the path; the model stays in
    // the body, as on OpenAI proper.
    if (path === '/responses') {
      return inference({ ...req, path: '/openai/responses' });
    }

    // Files live under `/openai` like the responses surface: no deployment in the
    // path, and the inference api-version applies. v0.1 got this rewrite for free
    // from the `AzureOpenAI` SDK; without the SDK it has to be written down.
    if (path === '/files' || path.startsWith('/files/')) {
      return inference({ ...req, path: `/openai${path}` });
    }

    if (path === '/models') {
      return {
        wire: { ...req, path: '/openai/deployments' },
        apiVersion: DEPLOYMENTS_API_VERSION,
      };
    }
    if (path.startsWith('/models/')) {
      return {
        wire: {
          ...req,
          path: `/openai/deployments/${path.slice('/models/'.length)}`,
        },
        apiVersion: DEPLOYMENTS_API_VERSION,
      };
    }

    return inference(req);
  }

  /**
   * The deployment for this request.
   *
   * Configuration wins; otherwise it comes from `body.model`, which is the
   * documented exception at the top of this file.
   */
  private deploymentFor(req: WireRequest): string {
    if (this.deployment !== undefined) return this.deployment;

    const body = req.body as Record<string, unknown> | undefined;
    const model = body?.model;

    if (typeof model !== 'string' || model === '') {
      // Left empty rather than guessed: Azure answers 404 with a message naming
      // the missing deployment, which is a better clue than a fabricated name.
      return '';
    }
    return model;
  }
}

/** Azure paths carry no `/v1`; the version travels as a query parameter. */
function stripVersion(path: string): string {
  return path.startsWith('/v1/') ? path.slice(3) : path;
}
