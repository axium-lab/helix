/**
 * Google AI Studio — the endpoint that speaks the `gemini` dialect.
 *
 * Vertex AI is a separate transport over this same dialect (service account auth,
 * a regional host, and files backed by Cloud Storage), and lands in the resources
 * phase. That it is a transport and not a dialect is the whole payoff of splitting
 * the axes.
 */

import { FULL_CAPABILITIES } from '../core/index.js';
import type { Capabilities, DialectName, WireRequest } from '../core/index.js';
import { HttpTransport } from './base.js';
import type { HttpTransportConfig } from './base.js';

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';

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
}
