/**
 * Endpoints that speak the OpenAI wire format.
 *
 * Two of them, and the difference between them is the whole point of separating
 * transports from dialects: **OpenAI and Groq are not different formats, they are
 * different addresses.** Both answer `openai`.
 */

import { FULL_CAPABILITIES } from '../../core/index.js';
import type { Capabilities, DialectName, WireRequest } from '../../core/index.js';
import { HttpTransport } from '../base.js';
import type { HttpTransportConfig } from '../base.js';

const OPENAI_BASE_URL = 'https://api.openai.com';

export interface OpenAITransportConfig extends HttpTransportConfig {
  apiKey: string;
  /** Sent as `OpenAI-Organization`. */
  organization?: string;
  /** Sent as `OpenAI-Project`. */
  project?: string;
}

export class OpenAITransport extends HttpTransport {
  readonly dialect: DialectName = 'openai';
  readonly capabilities: Capabilities = FULL_CAPABILITIES;

  protected readonly provider = 'openai';
  protected readonly baseUrl: string;

  private readonly apiKey: string;
  private readonly organization?: string;
  private readonly project?: string;

  constructor(config: OpenAITransportConfig) {
    super(config);
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl ?? OPENAI_BASE_URL;
    if (config.organization !== undefined) this.organization = config.organization;
    if (config.project !== undefined) this.project = config.project;
  }

  prepare(req: WireRequest): Promise<WireRequest> {
    return Promise.resolve(
      this.withHeaders(req, {
        authorization: `Bearer ${this.apiKey}`,
        ...(this.organization !== undefined && {
          'openai-organization': this.organization,
        }),
        ...(this.project !== undefined && { 'openai-project': this.project }),
      }),
    );
  }
}

export interface OpenAICompatibleTransportConfig extends HttpTransportConfig {
  /** Required: there is no default address for "some OpenAI-compatible vendor". */
  baseUrl: string;
  /** Optional — a local Ollama needs none. */
  apiKey?: string;
  /**
   * Declare what this endpoint actually implements.
   *
   * Defaults to everything, because most vendors do support the generation
   * surface and claiming less would make `helix.capabilities` useless. But
   * compatibility is partial in practice: plenty of vendors serve
   * `/chat/completions` and nothing else, and saying so here is what lets a proxy
   * answer "no files on this endpoint" without spending a request to find out.
   */
  capabilities?: Partial<Capabilities>;
}

/**
 * Any vendor exposing an OpenAI-shaped API: Groq, Ollama, OpenRouter, vLLM, a
 * self-hosted gateway — and our own llm-mock, which is why the test suite needs no
 * special mocking layer. A mock endpoint is just another endpoint.
 */
export class OpenAICompatibleTransport extends HttpTransport {
  readonly dialect: DialectName = 'openai';
  readonly capabilities: Capabilities;

  protected readonly provider = 'openai';
  protected readonly baseUrl: string;

  private readonly apiKey?: string;

  constructor(config: OpenAICompatibleTransportConfig) {
    super(config);
    this.baseUrl = config.baseUrl;
    if (config.apiKey !== undefined) this.apiKey = config.apiKey;
    this.capabilities = { ...FULL_CAPABILITIES, ...config.capabilities };
  }

  prepare(req: WireRequest): Promise<WireRequest> {
    // No key, no header — rather than an `Authorization: Bearer undefined` that
    // some servers reject outright.
    if (this.apiKey === undefined) return Promise.resolve(req);

    return Promise.resolve(
      this.withHeaders(req, { authorization: `Bearer ${this.apiKey}` }),
    );
  }
}
