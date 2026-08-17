/**
 * The couriers.
 *
 * One per endpoint, not one per provider — the distinction that dissolves v0.1's
 * combinatorial explosion. Azure and Gemini Enterprise are transports over existing
 * dialects, not dialects of their own, and both are now built: between them they
 * add two endpoints and zero lines of translation.
 */

import {
  OpenAITransport,
  OpenAICompatibleTransport,
} from './openai.js';
import type {
  OpenAITransportConfig,
  OpenAICompatibleTransportConfig,
} from './openai.js';
import { GeminiTransport } from './gemini.js';
import type { GeminiTransportConfig } from './gemini.js';
import { AzureTransport } from './azure.js';
import type { AzureTransportConfig } from './azure.js';
import { GeminiEnterpriseTransport } from './gemini-enterprise.js';
import type { GeminiEnterpriseTransportConfig } from './gemini-enterprise.js';

export type { Transport } from './transport.js';
export { HttpTransport } from './base.js';
export type { HttpTransportConfig } from './base.js';

export {
  OpenAITransport,
  OpenAICompatibleTransport,
  GeminiTransport,
  AzureTransport,
  GeminiEnterpriseTransport,
};
export type {
  OpenAITransportConfig,
  OpenAICompatibleTransportConfig,
  GeminiTransportConfig,
  AzureTransportConfig,
  GeminiEnterpriseTransportConfig,
};

/**
 * Exported because minting a Google token is useful beyond this package — a
 * consumer reaching a sibling Google API needs exactly this and should not have
 * to add `google-auth-library` for it.
 */
export { GoogleAuth } from './google-auth.js';
export type {
  GoogleAuthConfig,
  ServiceAccountKey,
  TokenResult,
} from './google-auth.js';

export { parseSse, formatSse } from './sse.js';
export type { SseFrame } from './sse.js';
export { resolveUrl, DEFAULT_TIMEOUT_MS } from './http.js';

/**
 * Factory sugar over the classes, for when the shorter form reads better at the
 * call site. Exactly equivalent — `transports.openai(c)` is `new OpenAITransport(c)`.
 */
export const transports = {
  openai: (config: OpenAITransportConfig) => new OpenAITransport(config),
  openaiCompatible: (config: OpenAICompatibleTransportConfig) =>
    new OpenAICompatibleTransport(config),
  gemini: (config: GeminiTransportConfig) => new GeminiTransport(config),
  azure: (config: AzureTransportConfig) => new AzureTransport(config),
  geminiEnterprise: (config: GeminiEnterpriseTransportConfig) =>
    new GeminiEnterpriseTransport(config),
} as const;
