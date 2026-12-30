/**
 * The couriers.
 *
 * One per endpoint, not one per provider — the distinction that dissolves v0.1's
 * combinatorial explosion. Azure and Gemini Enterprise are transports over existing
 * dialects, not dialects of their own, and both are now built: between them they
 * add two endpoints and zero lines of translation. Claude in Microsoft Foundry and
 * Claude on Vertex AI are the third and fourth of the kind — the `anthropic`
 * dialect behind an Azure address and behind Google's publisher endpoints — and
 * the OpenAI door of Foundry (`azure/foundry-openai.ts`) the fifth: the `openai`
 * dialect behind the v1 route, where a prefix is the whole transport.
 *
 * ## Layout
 *
 * The root holds what every endpoint shares: the contract (`transport.ts`), the
 * base class (`base.ts`), the only `fetch` in the package (`http.ts`) and SSE
 * framing (`sse.ts`). Each vendor then gets a folder — `openai/`, `azure/`,
 * `google/`, `anthropic/` — holding its endpoints together with whatever else that vendor
 * needs: its own auth (`google/auth.ts`, `azure/auth.ts`, both on the shared
 * `auth.ts` core) or a files emulation
 * (`google/enterprise-files.ts`). Grouped by vendor rather than by dialect
 * because a vendor can serve several dialects (Gemini Enterprise also hosts
 * Anthropic models), while auth and storage are always the vendor's.
 */

import {
  OpenAITransport,
  OpenAICompatibleTransport,
} from './openai/openai.js';
import type {
  OpenAITransportConfig,
  OpenAICompatibleTransportConfig,
} from './openai/openai.js';
import { GeminiTransport } from './google/gemini.js';
import type { GeminiTransportConfig } from './google/gemini.js';
import { AzureTransport } from './azure/azure.js';
import type { AzureTransportConfig } from './azure/azure.js';
import { GeminiEnterpriseTransport } from './google/enterprise.js';
import type { GeminiEnterpriseTransportConfig } from './google/enterprise.js';
import { AnthropicTransport } from './anthropic/anthropic.js';
import type { AnthropicTransportConfig } from './anthropic/anthropic.js';
import { FoundryAnthropicTransport } from './azure/foundry-anthropic.js';
import { FoundryOpenAITransport } from './azure/foundry-openai.js';
import type { FoundryOpenAITransportConfig } from './azure/foundry-openai.js';
import { VertexAnthropicTransport } from './google/vertex-anthropic.js';
import type { VertexAnthropicTransportConfig } from './google/vertex-anthropic.js';
import type {
  FoundryAnthropicTransportConfig,
  FoundryHosting,
} from './azure/foundry-anthropic.js';

export type { Transport } from './transport.js';
export { HttpTransport } from './base.js';
export type { HttpTransportConfig } from './base.js';

export {
  OpenAITransport,
  OpenAICompatibleTransport,
  GeminiTransport,
  AzureTransport,
  GeminiEnterpriseTransport,
  AnthropicTransport,
  FoundryAnthropicTransport,
  FoundryOpenAITransport,
  VertexAnthropicTransport,
};
export type {
  OpenAITransportConfig,
  OpenAICompatibleTransportConfig,
  GeminiTransportConfig,
  AzureTransportConfig,
  GeminiEnterpriseTransportConfig,
  AnthropicTransportConfig,
  FoundryAnthropicTransportConfig,
  FoundryHosting,
  FoundryOpenAITransportConfig,
  VertexAnthropicTransportConfig,
};

/**
 * Exported because minting a Google token is useful beyond this package — a
 * consumer reaching a sibling Google API needs exactly this and should not have
 * to add `google-auth-library` for it.
 */
export { GoogleAuth } from './google/auth.js';
export type { GoogleAuthConfig, ServiceAccountKey } from './google/auth.js';

/**
 * Likewise for Microsoft: the same four ways in, minus the cryptography, and
 * no `@azure/identity` needed for the common cases. `scope` is required when
 * used directly; the transports fill in theirs — exported as `FOUNDRY_SCOPE`
 * (both Foundry doors) and `AZURE_OPENAI_SCOPE` (`AzureTransport`), the very
 * constants the transports default to, for a caller minting outside one.
 */
export { AZURE_OPENAI_SCOPE, AzureAuth, FOUNDRY_SCOPE } from './azure/auth.js';
export type { AzureAuthConfig, ServicePrincipal } from './azure/auth.js';

export { BearerAuth } from './auth.js';
export type { AccessToken, BearerAuthConfig, TokenResult } from './auth.js';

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
  anthropic: (config: AnthropicTransportConfig) => new AnthropicTransport(config),
  foundryAnthropic: (config: FoundryAnthropicTransportConfig) =>
    new FoundryAnthropicTransport(config),
  foundryOpenAI: (config: FoundryOpenAITransportConfig) => new FoundryOpenAITransport(config),
  vertexAnthropic: (config: VertexAnthropicTransportConfig) =>
    new VertexAnthropicTransport(config),
} as const;
