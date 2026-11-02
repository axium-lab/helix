/**
 * Anthropic's own API — the first of the endpoints that speak the `anthropic`
 * dialect.
 *
 * The others (Claude in Microsoft Foundry, Claude on Vertex AI) are the same
 * translator behind a different address and a different credential, which is the
 * whole point of keeping the axes apart. This one is the simplest: a bearer key,
 * a version header, and nothing to rewrite.
 */

import { FULL_CAPABILITIES } from '../../core/index.js';
import type { Capabilities, DialectName, WireRequest } from '../../core/index.js';
import { HttpTransport } from '../base.js';
import type { HttpTransportConfig } from '../base.js';

const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

export interface AnthropicTransportConfig extends HttpTransportConfig {
  apiKey: string;
  /**
   * Overrides the `anthropic-version` the dialect wrote.
   *
   * The dialect emits `2023-06-01`, which keeps `temperature`, `top_p` and
   * `top_k` alive for translated requests. Set `2026-10-21` here to opt into the
   * current version for this endpoint — and strip those three parameters
   * yourself, since on that version they are a 400 on every model.
   */
  apiVersion?: string;
  /**
   * `anthropic-beta` flags, joined with commas. The dialect never writes this
   * header (see its known gap 6); a feature behind a beta is enabled here.
   */
  betas?: string[];
  /**
   * `anthropic-workspace-id`, required on every request by a key that is not
   * scoped to a single workspace. A workspace-scoped key needs none.
   */
  workspaceId?: string;
}

export class AnthropicTransport extends HttpTransport {
  readonly dialect: DialectName = 'anthropic';
  /** Messages, Models and Files; no stored responses on this wire. */
  readonly capabilities: Capabilities = { ...FULL_CAPABILITIES, responseState: false };

  protected readonly provider = 'anthropic';
  protected readonly baseUrl: string;

  private readonly apiKey: string;
  private readonly apiVersion?: string;
  private readonly betas?: string;
  private readonly workspaceId?: string;

  constructor(config: AnthropicTransportConfig) {
    super(config);
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl ?? ANTHROPIC_BASE_URL;
    if (config.apiVersion !== undefined) this.apiVersion = config.apiVersion;
    if (config.betas !== undefined && config.betas.length > 0) {
      this.betas = config.betas.join(',');
    }
    if (config.workspaceId !== undefined) this.workspaceId = config.workspaceId;
  }

  /**
   * `Authorization: Bearer`, the form Anthropic documents first; the legacy
   * `x-api-key` is still accepted upstream but is not written here. Both
   * headers are removed from the inbound envelope first, so a client's
   * credential never travels on to the provider.
   */
  prepare(req: WireRequest): Promise<WireRequest> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      const key = name.toLowerCase();
      if (key === 'authorization' || key === 'x-api-key') continue;
      headers[key] = value;
    }

    return Promise.resolve(
      this.withHeaders(
        { ...req, headers },
        {
          authorization: `Bearer ${this.apiKey}`,
          ...(this.apiVersion !== undefined && { 'anthropic-version': this.apiVersion }),
          ...(this.betas !== undefined && { 'anthropic-beta': this.betas }),
          ...(this.workspaceId !== undefined && {
            'anthropic-workspace-id': this.workspaceId,
          }),
        },
      ),
    );
  }
}
