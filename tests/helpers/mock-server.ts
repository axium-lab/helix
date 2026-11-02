/**
 * Access to llm-mock, the team's mock server.
 *
 * Reachable without credentials and at no cost, which is what lets this tier run
 * in CI unconditionally. Configuration lives in `.env.test`, committed on purpose.
 *
 * The payoff of transports being a separate axis: a mock endpoint is just another
 * endpoint, so nothing here mocks a dialect or the `Helix` class.
 */

const root = process.env.HELIX_MOCK_BASE_URL ?? '';

export const MOCK = {
  /** Server root, with no dialect prefix. */
  root,
  apiKey: process.env.HELIX_MOCK_API_KEY ?? '',
  /** Documented by llm-mock as the canonical rejected key. */
  invalidApiKey: process.env.HELIX_MOCK_INVALID_API_KEY ?? '',

  /**
   * One prefix per wire format, verified 2026-08-04.
   *
   * The OpenAI one deliberately keeps the `/v1` the mock's docs publish — so these
   * tests also exercise `resolveUrl`'s version deduplication against a real
   * server, not just against unit fixtures.
   */
  openaiBaseUrl: `${root}/openai/v1`,
  geminiBaseUrl: `${root}/gemini`,
  /**
   * Anthropic, verified 2026-11-02: messages, streaming, models and the native
   * 401 shape, with either `Authorization: Bearer` or `x-api-key`. Files are
   * served only behind the legacy `files-api-2025-04-14` beta header, which the
   * files suite passes through the transport.
   */
  anthropicBaseUrl: `${root}/anthropic/v1`,
  /**
   * Gemini Enterprise, under the name v0.1 gave it. Re-verified 2026-08-15: it serves
   * generation, streaming and the publisher-model collection faithfully, and
   * enforces `Authorization: Bearer` like the real thing.
   *
   * No version segment, because Gemini Enterprise's own version is part of the path the
   * transport builds — unlike the Gemini prefix above.
   */
  geminiEnterpriseBaseUrl: `${root}/gemini-enterprise`,
} as const;

/**
 * Whether to skip this tier.
 *
 * Only when explicitly told to, or when the base URL is missing. A mock server
 * that is merely *down* must fail the build rather than silently skip — a green
 * run that tested nothing is worse than a red one.
 */
export const SKIP_MOCK =
  process.env.HELIX_MOCK_SKIP === '1' || root === '';

/** Network tests need more than vitest's 5 s default. */
export const NETWORK_TIMEOUT_MS = 20_000;
