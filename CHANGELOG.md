# Changelog

All notable changes to `@axium-lab/helix` are documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
with pre-1.0 conventions: minor bumps signal BREAKING changes; patch bumps are safe.

## [0.2.1] — 2026-08-14

### Fixed

- **Structured output on `gemini.interactions`.** Every request carrying
  `text.format` came back **400** — *"The value 'json' is not supported for 'type'
  at 'response_format'"* — so the surface could not do structured output at all.
  The encoder emitted `{ type: 'json', schema }`, and Google's `ResponseFormat` is
  a `oneOf` over `text`, `audio`, `image` and `video` with no `json` arm. What
  selects JSON is **`mime_type`**, not `type`, and the spec scopes `schema` to it
  ("Only applicable when mime_type is application/json"), so the schema was inert
  besides.

  `json_schema` now encodes as `{ type: 'text', mime_type: 'application/json',
  schema }`, and reports the dropped schema name the same way `generateContent`
  does. The decoder reads `mime_type`, which it never looked at: a client asking
  for `{ type: 'text', mime_type: 'application/json' }` was handed plain text.

  **`json_object` is no longer dropped.** It used to warn that the surface had no
  schema-less JSON mode, which was wrong — `schema` is optional and only `type` is
  required, so the mime type on its own *is* that mode. This is the path an OpenAI
  client takes with `response_format: { type: 'json_object' }`, and it was losing
  the request's intent on the way to a Gemini provider.

  Three things hid it, all now closed: Helix raised no warning, so nothing was
  visible until the provider answered; `api.llm-mock.dev` ignores `response_format`
  entirely and answers 200 to the broken shape and the valid one alike; and the
  manual tier covered `gemini.generate` but not this surface.

## [0.2.0] — 2026-08-10

**`0.2.0` is a complete rewrite.** v0.1 is frozen under `old_code/` as a reference
map of provider quirks; it is neither compiled nor tested. See
[`README.md`](./README.md) for what is and is not supported, and
[`CONCEPTS.md`](./CONCEPTS.md) for the design.

### Fixed

- **Gemini multi-turn tool use.** Every tool exchange against `generateContent`
  failed on the second turn with `400 Function call is missing a
  thought_signature in functionCall parts`: Gemini 3.x attaches a
  `thoughtSignature` to the `functionCall` part and requires it back when the call
  is replayed, and the dialect read that key only off *reasoning* parts —
  `thoughtSignature` is a **sibling of `functionCall`**, not a field inside it, so
  every other field in that branch came from one level deeper and this one was
  missed.

  `OutputToolCall.signature` and `InputToolCall.signature` now carry it, and both
  the blocking and the streaming encoders re-emit it beside `functionCall`. Since
  `OutputToolCall` and `InputToolCall` are the same shape, replaying a call is
  still a move rather than a conversion — callers need no special handling.

  Measured against `gemini-3.6-flash`: **the signature is necessary and
  sufficient.** Replaying with the `id` but no signature still fails, and the `id`
  itself is ignored — Gemini answers 200 with a foreign id, a synthesised one, or
  none at all — so the encoder still sends no `id` and **asymmetry 1 stands**.

### Added

- **Gemini's Interactions API**, as a second surface of the `gemini` dialect —
  `gemini.interactions`, alongside `gemini.generate`. Opt-in through
  `encodeOptions.surface`, so `generateContent` stays the default and no existing
  caller moves. Covers create, streaming and the stored-response lifecycle
  (`helix.responses.get` / `.cancel` / `.delete`, plus `store`, `background` and
  `previous_response_id`).

  Three things a caller should know before switching:

  - **No sampling controls exist on this surface.** `temperature`, `top_p`,
    `top_k`, `n` and the penalties are absent from `generation_config` — confirmed
    against both the OpenAPI document and the SDK types — so each one warns when
    dropped rather than disappearing.
  - **`reasoning.effort` maps directly** onto `thinking_level`, where
    `generateContent` only speaks token budgets. `'minimal'` is new on
    `reasoning.effort` for that reason, and `reasoning.summary` maps to
    `thinking_summaries`.
  - **Multi-turn tool use requires replaying the whole assistant turn**, reasoning
    included: the signature it carries is validated server-side. In exchange the
    round trip works, which it does not on `generateContent` — see
    `por-arreglar.md`.

  Native tools (`google_search`, `code_execution`, `url_context`, `file_search`,
  `google_maps`, `mcp_server`) survive a same-surface round trip through
  `passthrough` but do not translate to other dialects. Agent interactions
  (`deep-research-*`, `antigravity-*`) are refused rather than downgraded to a
  plain model call.

- **`InputReasoning`** in the request IR — the input-side twin of the existing
  `OutputReasoning`, carrying the opaque `signature` a provider validates when a
  tool call is replayed. Additive and optional; dialects that cannot express it
  are unaffected.
- **`EncodeOptions.surface`** selects which of a dialect's surfaces to emit on.
  Previously the surface could only be inherited from the request's source, so
  there was no way to say "send this to Interactions" for a request that arrived as
  OpenAI chat. Read by the `gemini` dialect; the `openai` one still infers its own.
- **`Capabilities.responseState`** reports whether an endpoint keeps responses as
  fetchable resources, so a caller can check before reaching for `responses.get`.
- **`responses.get` / `.cancel` / `.delete`** on the SDK, and the matching
  `responses.*` arms in `DecodedOperation` / `DecodedResponse`. Named after the IR's
  own vocabulary rather than any provider's noun, since OpenAI's `/v1/responses`
  serves the same three verbs (not yet implemented there).
- **`new Helix({ transport })` replaces `createHelix(config)`.** A class, so error
  mapping lives in one inherited method instead of wrapping each resource by hand,
  and consumers can subclass it to add telemetry or caching.
- **`dialects` are public API.** `openai` (both `/v1/chat/completions` and
  `/v1/responses`) and `gemini`, each with `decodeRequest` / `encodeRequest` /
  `decodeResponse` / `encodeResponse`, `decodeStream` / `encodeStream` and
  `encodeError`. Pure functions, no network — this is what lets Axium translate
  between providers over HTTP without Helix owning a server.
- **`transports` replace `HelixProviderKind`.** The old single axis conflated three:
  wire dialect × auth × endpoint. `OpenAITransport`, `AzureTransport`,
  `GeminiTransport` and `OpenAICompatibleTransport` (Groq, Ollama, OpenRouter, vLLM).
  Azure required **no translation code**: it is an endpoint speaking the `openai`
  dialect.
- **Streaming**, decoding and encoding, in both directions and across dialects. A
  Gemini stream can be served to an OpenAI client and vice versa.
- **Tool calling** throughout, including across dialects — OpenAI fragments tool
  arguments and Gemini sends them whole, and both directions are handled.
- **`files.*`** on OpenAI, Azure and Gemini, including Gemini's two-step resumable
  upload protocol.
- **`models.*`** normalised across providers.
- **`ResponseAccumulator` and `eventsToResponse`** — assemble a stream of events
  back into a `HelixResponse`.
- **Zero runtime dependencies.** Provider SDKs are devDependencies used through
  `import type` only, enforced by `verbatimModuleSyntax` and verified at build time
  by `scripts/check-dist.mjs`, which fails the build if one reaches the emitted
  `.d.ts`.
- **Three test tiers**: unit against fixtures (no network, and guarded so that a
  unit test reaching the network fails), mock against llm-mock, integration against
  real providers with self-skipping.

### Changed — BREAKING relative to `0.1.0`

- **The IR is a superset of the wire, not an ergonomic simplification.**
  `ResponsesCreateParams` carried 6 fields, so translating silently dropped client
  parameters. Unrecognised fields are now kept in `passthrough`, and lossy
  conversions surface as `HelixWarning` instead of vanishing.
- **`decodeResponse` returns `DecodedResponse`**, a union discriminated by
  operation, because a model list is not a `HelixResponse`.
- **`metadata` on responses** is `{ provider, raw }` rather than
  `Partial<Record<HelixProviderKind, unknown>>`, so the public type no longer has to
  know a closed list of providers.
- **`isHelixError` checks a `Symbol.for` brand** rather than using `instanceof`, so
  it still works when a consumer ends up with two copies of the package.
- **Provider SDKs dropped from runtime** in favour of raw `fetch`, so unknown fields
  can be forwarded verbatim.

### Not implemented

Stated here because their absence is a compatibility fact, not a roadmap:

- **Anthropic** — neither dialect nor transport. `dialects.anthropic` does not
  compile.
- **Vertex AI** — started and reverted. It needs OAuth service-account signing and
  has no Files API, and there is no way to verify either without live credentials.
- **Bedrock**, and the `embeddings` / `batches` / `images` / `audio` / `fine-tuning`
  surfaces.

### Known limitations

- File uploads are held in memory; there is no streaming upload.
- Model names are not translated between providers — that is a policy decision for
  the caller.
- `HelixResponse` has no `passthrough`; provider extras on a response survive only
  in `metadata.raw`.

## [0.1.0] — frozen on `main`

Never published. Preserved under `old_code/`, with 8 ADRs in `old_code/docs/adr/`.

### Added

- **`createHelix(config)` factory** with a discriminated union on `provider`, and
  the `Helix` interface exposing `responses.create`, `files.*`, `models.list` and
  `test.connection`. (ADR-0002)
- **Four providers:** OpenAI, Azure OpenAI, Gemini (AI Studio) and Gemini
  Enterprise (Vertex AI). (ADR-0003)
- **`HelixError`** — one error class for every provider, with a discriminated
  `category` and a `httpStatus` that is always a number. (ADR-0006)
- **Normalised `files` and `models`**, including Google Cloud Storage as the file
  backend for Vertex AI, which has no Files API.
- **Test suite against [llm-mock](https://github.com/axium-lab/llm-mock)**, running
  with no credentials and no cost.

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
  `purpose: HelixFilePurpose`. (ADR-0005)

### Removed

- **BREAKING:** `provider: "custom"` removed from `HelixConfig`. Any
  OpenAI-compatible endpoint is reached via `provider: "openai"` with `baseUrl`.

[Unreleased]: https://github.com/axium-lab/helix/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/axium-lab/helix/tree/main
[0.0.1]: https://github.com/axium-lab/helix/releases/tag/v0.0.1
