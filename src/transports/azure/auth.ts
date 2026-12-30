/**
 * Microsoft Entra ID credentials, for the Azure transports that take a bearer
 * token instead of a key.
 *
 * The Azure counterpart of `../google/auth.ts`, built on the same `BearerAuth`
 * core: static token, delegation, a configured credential, and — when nothing is
 * configured — the platform's own identity. What differs is every detail of the
 * last two, which is why this is a sibling and not a parameterisation.
 *
 * ## Simpler than Google in one place, harder in another
 *
 * A **service principal** mints with a plain `client_credentials` grant: one
 * form-encoded POST to the tenant's token endpoint, no JWT, no `crypto.subtle`.
 * This file does no cryptography at all.
 *
 * A **managed identity**, on the other hand, is not one endpoint but three, and
 * which one exists depends on where the process runs:
 *
 * - **IMDS** on a VM or VMSS: `http://169.254.169.254/metadata/identity/oauth2/token`.
 * - **App Service, Functions, Container Apps**: no IMDS. The platform publishes
 *   `IDENTITY_ENDPOINT` and `IDENTITY_HEADER` in the environment instead, and
 *   the header value has to be echoed back.
 * - **AKS with Workload Identity** and **Azure Arc**: a federated token read
 *   from a file, or a challenge file written by the host. Both need the
 *   filesystem, which this all-web-APIs module does not touch. They go through
 *   `getAccessToken`, wrapping `@azure/identity`.
 *
 * The first two are detected rather than configured: `IDENTITY_ENDPOINT` set
 * means App Service, otherwise IMDS.
 *
 * ## The link-local address
 *
 * `169.254.169.254` is link-local. Off Azure the connection does not get refused
 * the way `metadata.google.internal` fails to resolve — it hangs until the
 * socket gives up. The probe therefore carries its own short timeout, as the
 * official SDKs' does, so that the "nothing configured" message below is
 * reached on a laptop in a second rather than in a minute.
 *
 * ## Scope is the caller's
 *
 * Entra tokens are minted *for* a resource, and the Azure transports do not
 * agree on which: the two Foundry doors want `https://ai.azure.com/.default`,
 * the Azure OpenAI deployments API
 * `https://cognitiveservices.azure.com/.default`. So `scope` is required here
 * and each transport supplies its own default. A managed identity endpoint
 * takes the bare `resource` instead — the same string with `/.default` cut off,
 * derived rather than configured twice.
 */

import { HelixError } from '../../core/index.js';
import { BearerAuth, describeFailure, readTokenResponse } from '../auth.js';
import type { BearerAuthConfig, MintedToken } from '../auth.js';

/**
 * The audience Foundry's data plane checks an Entra token against. Both Foundry
 * doors — `FoundryOpenAITransport` and `FoundryAnthropicTransport` — default to
 * it, so one token serves the two.
 */
export const FOUNDRY_SCOPE = 'https://ai.azure.com/.default';

/** The audience Azure OpenAI checks an Entra token against: `AzureTransport`'s default. */
export const AZURE_OPENAI_SCOPE = 'https://cognitiveservices.azure.com/.default';

/** Where a token comes from, in order of precedence. See `AzureAuth.token`. */
export interface AzureAuthConfig extends BearerAuthConfig {
  /** A service principal: the client-secret flow. */
  credentials?: ServicePrincipal;
  /**
   * The resource to mint for, as a `/.default` scope. Each transport fills in
   * its own; set it only to reach a sovereign cloud or a different audience.
   */
  scope?: string;
  /**
   * For a user-assigned managed identity. Without it the platform uses the
   * system-assigned one, and errors with `Identity not found` if there is none.
   */
  managedIdentityClientId?: string;
}

/**
 * The three values a service principal registration gives you — the same
 * three `@azure/identity` reads from `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and
 * `AZURE_CLIENT_SECRET`.
 */
export interface ServicePrincipal {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  /**
   * `https://login.microsoftonline.com` unless the tenant lives in a sovereign
   * cloud (`login.microsoftonline.us`, `login.chinacloudapi.cn`).
   */
  authorityHost?: string;
}

const DEFAULT_AUTHORITY_HOST = 'https://login.microsoftonline.com';

const IMDS_TOKEN_URL = 'http://169.254.169.254/metadata/identity/oauth2/token';
const IMDS_API_VERSION = '2018-02-01';
const APP_SERVICE_API_VERSION = '2019-08-01';

/**
 * How long to wait for a managed identity endpoint before deciding there is
 * none. `@azure/identity` probes IMDS with a budget of this order; a laptop
 * reaches the "nothing configured" error in one second instead of hanging.
 */
const MANAGED_IDENTITY_TIMEOUT_MS = 1_000;

/** What Entra issues by default, assumed only when the response says nothing. */
const TOKEN_LIFETIME_S = 3600;

const PROVIDER = 'azure';
const VENDOR = 'Microsoft';

export class AzureAuth extends BearerAuth {
  private readonly config: AzureAuthConfig;
  private readonly scope: string;

  /**
   * `scope` is required at this level because there is no sensible default
   * across Azure services; the transports add theirs before calling this.
   */
  constructor(config: AzureAuthConfig & { scope: string }) {
    super(config);
    this.config = config;
    this.scope = config.scope;
  }

  /**
   * After `accessToken` and `getAccessToken`, which `BearerAuth` handles:
   *
   * 3. `credentials` — a service principal, `client_credentials` grant.
   * 4. nothing configured — the managed identity of the host, through whichever
   *    of the two HTTP endpoints this host has.
   */
  protected mint(): Promise<MintedToken> {
    const { credentials } = this.config;
    return credentials
      ? this.mintFromServicePrincipal(credentials)
      : this.mintFromManagedIdentity();
  }

  private async mintFromServicePrincipal(sp: ServicePrincipal): Promise<MintedToken> {
    const authority = (sp.authorityHost ?? DEFAULT_AUTHORITY_HOST).replace(/\/+$/, '');
    const tokenUrl = `${authority}/${sp.tenantId}/oauth2/v2.0/token`;

    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: sp.clientId,
      client_secret: sp.clientSecret,
      scope: this.scope,
    });

    const res = await this.fetch(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!res.ok) {
      // Entra answers `{error, error_description, error_codes}`; the description
      // carries the `AADSTS…` code that Microsoft's own docs are indexed by.
      const detail = await describeFailure(res);
      throw new HelixError({
        category: 'auth_error',
        message:
          `Microsoft Entra ID rejected the service principal '${sp.clientId}' ` +
          `in tenant '${sp.tenantId}': ${detail}`,
        provider: PROVIDER,
        httpStatus: res.status,
      });
    }

    return readTokenResponse(res, {
      provider: PROVIDER,
      vendor: VENDOR,
      source: 'the token request',
      fallbackLifetimeS: TOKEN_LIFETIME_S,
    });
  }

  private async mintFromManagedIdentity(): Promise<MintedToken> {
    const endpoint = managedIdentityEndpoint();
    const url = new URL(endpoint.url);
    url.searchParams.set('api-version', endpoint.apiVersion);
    url.searchParams.set('resource', resourceOf(this.scope));
    if (this.config.managedIdentityClientId !== undefined) {
      url.searchParams.set('client_id', this.config.managedIdentityClientId);
    }

    let res: Response;
    try {
      res = await this.fetch(url.toString(), {
        headers: endpoint.headers,
        signal: AbortSignal.timeout(MANAGED_IDENTITY_TIMEOUT_MS),
      });
    } catch (cause) {
      // Off Azure this is a timeout on a link-local address, or a connection
      // refused on a stale IDENTITY_ENDPOINT — baffling either way. Reaching
      // here means nothing was configured, so the message names every way out.
      throw new HelixError({
        category: 'auth_error',
        message:
          'No Azure credentials configured, and no managed identity endpoint ' +
          'answered (expected outside Azure). Pass one of: `credentials` (a ' +
          'service principal: tenantId, clientId, clientSecret), `accessToken` ' +
          '(a token you minted), or `getAccessToken` (a callback, e.g. wrapping ' +
          '@azure/identity).',
        provider: PROVIDER,
        cause,
      });
    }

    if (!res.ok) {
      throw new HelixError({
        category: 'auth_error',
        message:
          `The managed identity endpoint (${endpoint.kind}) refused to issue a ` +
          `token: ${await describeFailure(res)}. Check that an identity is ` +
          `assigned to this host and has a role on the target resource.`,
        provider: PROVIDER,
        httpStatus: res.status,
      });
    }

    return readTokenResponse(res, {
      provider: PROVIDER,
      vendor: VENDOR,
      source: `the managed identity endpoint (${endpoint.kind})`,
      fallbackLifetimeS: TOKEN_LIFETIME_S,
    });
  }
}

interface ManagedIdentityEndpoint {
  kind: 'App Service' | 'IMDS';
  url: string;
  apiVersion: string;
  headers: Record<string, string>;
}

/**
 * App Service when the platform says so, IMDS otherwise.
 *
 * `process` is read through `globalThis` and guarded, so this module still has
 * no Node import and loads on a worker runtime — where it simply never finds the
 * variables and goes to IMDS, which is the right answer there too.
 */
function managedIdentityEndpoint(): ManagedIdentityEndpoint {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env;
  const identityEndpoint = env?.IDENTITY_ENDPOINT;
  const identityHeader = env?.IDENTITY_HEADER;

  if (identityEndpoint !== undefined && identityEndpoint !== '' && identityHeader !== undefined) {
    return {
      kind: 'App Service',
      url: identityEndpoint,
      apiVersion: APP_SERVICE_API_VERSION,
      headers: { 'x-identity-header': identityHeader },
    };
  }

  return {
    kind: 'IMDS',
    url: IMDS_TOKEN_URL,
    apiVersion: IMDS_API_VERSION,
    headers: { metadata: 'true' },
  };
}

/** `https://ai.azure.com/.default` → `https://ai.azure.com`. */
function resourceOf(scope: string): string {
  return scope.replace(/\/\.default$/, '');
}

/* ──────────────────────────── key, or a token ──────────────────────────── */

export type ResolvedCredential =
  | { kind: 'key'; apiKey: string }
  | { kind: 'entra'; auth: AzureAuthConfig };

/**
 * Which of the two credential families a transport config chose.
 *
 * Both Azure transports take a key *or* Entra ID, with different headers and
 * scopes but the same rule: a key wins outright when it is the only thing
 * given; a key next to any Entra field is refused rather than ranked, because
 * the caller has two ideas of how to get in and picking one silently would make
 * the other look ignored; nothing at all is the managed identity path, which is
 * a valid choice and not a missing key.
 */
export function resolveCredential(
  config: AzureAuthConfig & { apiKey?: string },
  transportName: string,
  provider: string,
): ResolvedCredential {
  const { apiKey, accessToken, getAccessToken, credentials, fetchImpl } = config;
  const hasEntra =
    accessToken !== undefined || getAccessToken !== undefined || credentials !== undefined;

  if (apiKey !== undefined && apiKey !== '') {
    if (hasEntra) {
      throw new HelixError({
        category: 'invalid_request',
        message:
          `${transportName} takes \`apiKey\` or an Entra ID credential ` +
          '(`accessToken`, `getAccessToken`, `credentials`), not both.',
        provider,
      });
    }
    return { kind: 'key', apiKey };
  }

  return {
    kind: 'entra',
    auth: {
      ...(accessToken !== undefined && { accessToken }),
      ...(getAccessToken !== undefined && { getAccessToken }),
      ...(credentials !== undefined && { credentials }),
      ...(config.managedIdentityClientId !== undefined && {
        managedIdentityClientId: config.managedIdentityClientId,
      }),
      // Threaded through so a unit test dies on the API call, not the token call.
      ...(fetchImpl !== undefined && { fetchImpl }),
    },
  };
}

/**
 * The envelope without any credential a client may have sent: `authorization`,
 * `x-api-key` and Azure's `api-key`, the three headers either Azure door or
 * Anthropic proper would honour. Lowercased, as `withHeaders` would anyway.
 */
export function stripCredentials(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const key = name.toLowerCase();
    if (key === 'authorization' || key === 'x-api-key' || key === 'api-key') continue;
    kept[key] = value;
  }
  return kept;
}
