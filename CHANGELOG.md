# Changelog

All notable changes to `@axium-lab/helix` are documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
with pre-1.0 conventions: minor bumps signal BREAKING changes; patch bumps are safe.

## [Unreleased]

**Status: `0.2.0` is a full rewrite, in progress on the `refactor` branch.** v0.1 is
frozen under `old_code/` as a reference map of provider quirks — it is neither
compiled nor tested. See [`README.md`](./README.md) for the motivation,
[`CONCEPTS.md`](./CONCEPTS.md) for the design and [`API.md`](./API.md) for the
public surface.

### Added

- **Project scaffolding** — `package.json` (ESM + CJS, subpath exports for
  `./core`, `./dialects`, `./transports`), `tsconfig.json`, `vitest.config.ts`.
  The bundler is deliberately not wired up yet: there is nothing to build until
  `src/` exists.
- **Zero runtime dependencies.** Provider SDKs (`openai`, `@anthropic-ai/sdk`,
  `@google/genai`) are devDependencies used through `import type` only, to type
  foreign wire formats without shipping them. Enforced by `verbatimModuleSyntax`.
- **Stricter compiler settings** beyond `strict`: `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, `noImplicitOverride`,
  `noFallthroughCasesInSwitch`.

### Planned — BREAKING relative to `0.1.0`

Design agreed, implementation pending. Nothing here is on disk yet.

- **`new Helix({ transport })` replaces the `createHelix(config)` factory.** `Helix`
  becomes a class, so error mapping lives in a single inherited method instead of
  wrapping each resource by hand, and consumers can extend it.
- **`dialects` become public API.** Each dialect (`openai`, `anthropic`, `gemini`)
  exposes `decodeRequest` / `encodeRequest` / `decodeResponse` / `encodeResponse`,
  plus `decodeStream` / `encodeStream` and `encodeError`. Pure functions, no
  network. This is what lets the parent project (Axium) translate between
  providers over HTTP without Helix owning a server.
- **`transports` replace `HelixProviderKind`.** The old single axis conflated
  three: wire dialect × auth/transport × endpoint. `azure` is no longer a
  provider, it is an endpoint speaking the `openai` dialect; same for `vertex`
  against `gemini`.
- **Anthropic support**, as a first-class dialect with full parity. It did not
  exist in `0.1.0`.
- **Tool calling** — `0.1.0` only modelled message output (`OutputItem =
  OutputMessage`).
- **Streaming** — `0.1.0` hardcoded `stream: false`. Helix will emit a stream of
  IR events; turning those into SSE is the consumer's responsibility.
- **The IR becomes a superset of the wire, not an ergonomic simplification.**
  `ResponsesCreateParams` carried 6 fields, so translating silently dropped
  client parameters (`top_p`, `seed`, `stop`, `n`, `tools`). Unrecognised fields
  are now preserved in `passthrough`, and lossy conversions surface as
  `HelixWarning` instead of vanishing.
- **`metadata` shape changes** from `Partial<Record<HelixProviderKind, unknown>>`
  to `{ provider: string; raw: unknown }`, so the public type no longer has to
  know the closed list of providers.
- **Provider SDKs dropped from runtime** in favour of raw `fetch`, so unknown
  fields can be forwarded verbatim during translation.

## [0.1.0] — frozen on `main`

Never published. Preserved under `old_code/`, along with 8 ADRs in
`old_code/docs/adr/`.

### Added

- **`createHelix(config)` factory** with a discriminated union on `provider`, and
  the `Helix` interface exposing `responses.create`, `files.*`, `models.list` and
  `test.connection`. (ADR-0002)
- **Four providers:** OpenAI, Azure OpenAI, Gemini (AI Studio) and Gemini
  Enterprise (Vertex AI). (ADR-0003)
- **`HelixError`** — one error class for every provider, with a discriminated
  `category`, a `httpStatus` that is always a number (`502` for
  `connection_error`, `504` for `timeout`, `500` otherwise) so it can be
  forwarded straight to a client. (ADR-0006)
- **Normalised `files` and `models`** across all four providers, including
  Google Cloud Storage as the file backend for Vertex AI, which has no Files API.
- **Test suite against [llm-mock](https://github.com/axium-lab/llm-mock)**,
  running with no credentials and no cost.

### Known limitations

Carried forward as the motivation for `0.2.0`: no streaming, no tool calling, no
Anthropic, and a request IR too narrow to translate without loss.

## [0.0.1] — 2026-04-29

Initial test release. The public API is unstable and may change without warning
before `0.1.0`. Not intended for production workloads.

### Added

- **`createHelix(config: HelixConfig)` factory** — single entry point with a
  discriminated union on `provider: "openai" | "azure" | "custom" | "vertex"`.
  (ADR-0002)
- **`Helix` interface** with namespaced operations: `responses.create`,
  `files.{create,list,delete}`, `models.list`, `test`. (ADR-0002)
- **OpenAI provider** via the official `openai` SDK. (ADR-0003)
- **Azure OpenAI provider** via `AzureOpenAI`; `models.list` uses native `fetch`
  against the deployments endpoint with a hardcoded api-version. (ADR-0003,
  ADR-0004)
- **Custom OpenAI-compatible provider** for self-hosted or third-party endpoints.
  (ADR-0003)
- **`FilesCreateParams`** with `file: File | Blob` and required
  `purpose: HelixFilePurpose` (literal union mirroring OpenAI's `FilePurpose`).
  (ADR-0005)

### Removed

- **BREAKING:** `provider: "custom"` removed from `HelixConfig`. The OpenAI
  adapter already accepts an optional `baseUrl`, so any OpenAI-compatible
  endpoint can be reached via `provider: "openai"` with `baseUrl` set.

[Unreleased]: https://github.com/axium-lab/helix/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/axium-lab/helix/tree/main
[0.0.1]: https://github.com/axium-lab/helix/releases/tag/v0.0.1
