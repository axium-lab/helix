# Changelog

All notable changes to `@axium-lab/helix` are documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
with pre-1.0 conventions: minor bumps signal BREAKING changes; patch bumps are safe.

## [Unreleased]

## [0.4.4] — 2026-12-30

### Added

- **`FOUNDRY_SCOPE`** and **`AZURE_OPENAI_SCOPE`** exported from the package
  root: the Entra ID scopes the Azure transports default to
  (`https://ai.azure.com/.default` for `FoundryOpenAITransport` and
  `FoundryAnthropicTransport`, `https://cognitiveservices.azure.com/.default`
  for `AzureTransport`). For a caller that builds its own `AzureAuth` outside a
  transport — `new AzureAuth({ scope: FOUNDRY_SCOPE }).tokenWithExpiry()` — and
  should not have to copy the literal. `scope` stays required on `AzureAuth`.

### Changed

- The Foundry scope is defined once, in `transports/azure/auth.ts`, instead of
  once per Foundry transport. No behaviour change.

## [0.4.3] — 2026-12-30

### Added

- **`BearerAuth.tokenWithExpiry()`**, inherited by `GoogleAuth` and `AzureAuth`:
  `token()` plus when it expires, as the newly exported `AccessToken`
  (`{ token, expiresAt? }`). For a caller that builds a transport per request and
  keeps its own token cache outside it, which until now had to guess a TTL — wrong
  on the GCE/Cloud Run metadata server, whose token may have minutes left.
  `expiresAt` is epoch milliseconds and the real expiry, without the 60-second
  refresh margin taken off; it is absent for a static `accessToken` and for a
  `getAccessToken` that returns a bare string. Same precedence, cache and
  in-flight mint as `token()`, whose signature and behaviour are unchanged.

## [0.4.2] — 2026-12-11

### Added

- **`FoundryOpenAITransport`** — the OpenAI door of a Microsoft Foundry resource,
  the `/openai/v1` route Microsoft recommends: no `api-version`, model in the
  body, every catalogue model but Claude (GPT, Grok, DeepSeek, Llama, MAI). The
  `openai` dialect behind an `/openai` prefix and a credential, nothing else:
  unlike `AzureTransport` it rewrites no paths, so a route the dialect has no
  operation for (`/v1/embeddings`, `/v1/responses/{id}`, `/v1/files/{id}/content`)
  is forwarded as-is — the property a pass-through proxy needs and the
  deployments door cannot offer. Takes `resource` or `baseUrl` (a classic
  `openai.azure.com` host serves the route too), a key as `api-key` or Entra ID
  through `AzureAuth` with the `https://ai.azure.com/.default` scope, and strips client
  credentials like its siblings. Replaces the `OpenAICompatibleTransport`
  workaround the README used to suggest. Unit-tested with a mocked `fetch`;
  the mock tier runs it against llm-mock's `/openai/v1` with a bearer (the only
  credential the mock honours there); the integration suite self-skips without
  `HELIX_FOUNDRY_RESOURCE` and a credential.
- README: other vendors' deployments do work through `AzureTransport`'s
  deployments route on a Foundry resource (Grok, verified live by the team);
  the earlier "do not count on them" is gone.

- **Microsoft Entra ID on `AzureTransport` and `FoundryAnthropicTransport`**,
  through a new `AzureAuth` built on the same core as `GoogleAuth`. `apiKey` is
  now optional on both; without it the transport sends `Authorization: Bearer`,
  minted in the same four ways as Google's and in the same order — a static
  `accessToken`, a `getAccessToken` callback (the one-liner over
  `@azure/identity`), a service principal in `credentials` (`client_credentials`
  grant, no cryptography), or nothing: the host's managed identity, through the
  `IDENTITY_ENDPOINT` App Service, Functions and Container Apps publish, otherwise
  IMDS. The IMDS probe has a one-second timeout, because `169.254.169.254` hangs
  rather than refuses off Azure. `scope` defaults per transport
  (`https://ai.azure.com/.default` on Foundry,
  `https://cognitiveservices.azure.com/.default` on Azure OpenAI);
  `managedIdentityClientId` selects a user-assigned identity. A key next to an
  Entra credential is refused in the constructor; nothing at all is the managed
  identity path, not an error. AKS Workload Identity, Azure Arc and
  certificate-based principals are not native: go through `getAccessToken`.

  Unit-tested with a mocked `fetch`, including both managed identity endpoints
  and their string-typed expiries; the mock tier runs Foundry with a static
  bearer against llm-mock; there is no automated live run in the repo. The integration
  suite accepts `HELIX_FOUNDRY_ACCESS_TOKEN` or a service principal in place of
  the key.

- **`BearerAuth`**, exported: the token cache, expiry margin and single in-flight
  mint that `GoogleAuth` and `AzureAuth` share. A third vendor extends it and
  writes `mint()` only. `TokenResult` now comes from here; `GoogleAuth`'s API is
  unchanged and its tests did not move. The shared response reader accepts
  `expires_in` as a string and falls back to `expires_on`, which is what Azure's
  identity endpoints send.

- **`FoundryAnthropicTransport`** — Claude in Microsoft Foundry, the second of the
  four endpoints that speak the `anthropic` dialect (phase 2 of three). Not a line
  of translation: it prefixes `/anthropic` to the dialect's paths, sends the key as
  `x-api-key`, and builds the host from `resource`
  (`https://{resource}.services.ai.azure.com`) or takes `baseUrl`, never both.
  `body.model` is the deployment name, and the transport does not read it.

  What the door does not serve lands on `capabilities`: `models: false` (Microsoft
  documents no Models API on Foundry, so `test.connection()` answers `false` there)
  and `files` from the new `hosting` option — `'azure'`, the default, has no Files
  API and a file operation is refused with `invalid_request` before any bytes
  leave; `'anthropic'` has one. `apiVersion` and `betas` work as on
  `AnthropicTransport`; there is no `workspaceId`. Entra ID came later in this
  cycle, through `AzureAuth` (above).

  Verified against llm-mock's `/anthropic/v1` with `x-api-key` — generation,
  streaming and the 401 shape — and live by the team against a Foundry resource.
  The integration suite self-skips without `HELIX_FOUNDRY_RESOURCE` and a
  credential.

- **The `anthropic.vertex` surface and `VertexAnthropicTransport`** — Claude on
  Vertex AI (Google's "Claude Models on Google Cloud, Google managed"), phase 3 of
  three. Vertex changes the request body — `model` moves to the URL,
  `anthropic_version` replaces the header as a field, streaming is the
  `:streamRawPredict` verb — so it is a **surface of the `anthropic` dialect**,
  opt-in through `encodeOptions.surface` like `gemini.interactions`, and not a
  body-reading transport. The rule is now written in `CONCEPTS.md`: if the JSON
  changes, it is the dialect's job. The default surface is unchanged; nothing
  moves for existing callers.

  The transport is the `anthropic` sibling of `GeminiEnterpriseTransport`: same
  hosts (`global`, `us`/`eu`, regional), same `GoogleAuth`, and the publisher
  prefix carried over without reading a byte — the host table and the prefix now
  live in a shared, unexported `google/endpoint.ts`. It **requires** the surface:
  a `/v1/messages` request is refused before the network with the option named.
  `models`, `files` and `responseState` are `false`, as Google documents.

  The dialect also recognises the surface inbound (`POST /v1/models/{m}:rawPredict`),
  so a proxy can translate from a Vertex-shaped client. `WireSurface` gains the
  value; the union was already open, so no exhaustive `switch` breaks.

  **Unit-tested with mocked `fetch` only; never run against a real project.** The
  live suite reuses the Gemini Enterprise service account and runs when
  `HELIX_VERTEX_ANTHROPIC_MODEL` is set.

### Changed

- **`FoundryOpenAITransport` mints Entra tokens for `https://ai.azure.com/.default`**
  by default (0.4.1-beta.3), the Foundry audience `FoundryAnthropicTransport`
  already used and the one Microsoft's v1 samples request on both the
  `services.ai.azure.com` and the `openai.azure.com` host. Up to 0.4.1-beta.2
  the default was `https://cognitiveservices.azure.com/.default`; pass it as
  `scope` to keep the old audience. `AzureTransport` is unchanged. Keys are
  unaffected.

- **Docs brought in line with the code**: the README, and the `docs/` site
  (version, nine transports, `FoundryOpenAITransport`, stored-response
  operations, `HelixRequest` fields, the export list, the mapping table).

### Fixed

- **`AzureTransport` now strips `authorization`, `x-api-key` and `api-key` from
  the envelope** before adding its own credential, as `FoundryAnthropicTransport`
  and `AnthropicTransport` already did. A proxied client's `Authorization` used
  to travel on to the resource in key mode.

## [0.4.0] — 2026-11-03

### Added

- **The `anthropic` dialect** — `POST /v1/messages`, generation, streaming in
  both directions, models and files — and **`AnthropicTransport`**, the first of
  the four endpoints that speak it. Phase 1 of three: Anthropic's own API; Claude
  in Microsoft Foundry and Claude on Vertex AI are each a transport away.

  The dialect writes `anthropic-version: 2023-06-01` rather than `2026-10-21`,
  because on the newer version `temperature`, `top_p` and `top_k` are a 400 on
  every model and a translated OpenAI or Gemini request routinely carries one.
  `AnthropicTransport({ apiVersion })` overrides it. Note that current models
  reject those parameters regardless of version — measured against
  `claude-haiku-5-5` — and the dialect sends what it was given.

  What the Messages wire taught the IR, each with a test: `max_tokens` is
  required (defaulted to 8192 with a warning); `input_tokens` excludes cached
  tokens (the cache counts are added back in, so the IR field means what it means
  elsewhere); thinking blocks carry a `signature` that must be replayed and a
  `redacted_thinking` block has no text; a refusal is a stop reason plus
  `stop_details`, not content; tool results live in a `user` turn with an explicit
  `is_error`; the `tool_choice` object also carries `disable_parallel_tool_use`.

  Verified against llm-mock (`/anthropic/v1`, with `Authorization: Bearer`) and
  live against `api.anthropic.com`: a generation, a stream, a request translated
  from OpenAI with tools, and the model list.

- **`AnthropicTransport` config:** `apiVersion`, `betas` (joined into
  `anthropic-beta`) and `workspaceId` (`anthropic-workspace-id`, for a key that
  is not scoped to one workspace). Any `authorization` or `x-api-key` that
  arrived on the envelope is stripped before ours is added.

- **`decodeMessagesUsage`**, the fifth public usage mapper, alongside the four
  existing ones.

- **`@anthropic-ai/sdk` 1.3.0** as a devDependency, for the wire types only.
  `scripts/check-dist.mjs` keeps it out of the published `.d.ts`.

### Changed

- **`HelixRequest.reasoning.effort` accepts `xhigh` and `max`**, Anthropic's two
  levels above `high`. The OpenAI `/v1/responses` and Gemini Interactions encoders
  clamp them to `high` with a `lossy_conversion` warning.

- **`HelixFinishReason` gains `context_window_exceeded`**, for Anthropic's
  `model_context_window_exceeded`. The OpenAI and Gemini encoders write it as their
  length cut-off (`length`, `MAX_TOKENS`), and `ResponseAccumulator` reports it as
  `incomplete`. An exhaustive `switch` over the union in consumer code needs the
  new arm, which is why this is a minor bump by this project's pre-1.0 convention.

- **The dialect registry is a complete `Record<DialectName, Dialect>`**, no
  longer a partial one.

### Known gaps

Listed at the bottom of `src/dialects/anthropic/index.ts`: server and
Anthropic-defined tools do not translate (and, unlike Gemini's native tools, do not
survive a same-dialect round trip); server tool result blocks and citations stay in
`metadata.raw`; `pause_turn` decodes as `end_turn` + `incomplete`; a streamed
thinking signature reaches `response.done` but not the intermediate events;
per-block `cache_control` is dropped; an inbound `anthropic-beta` header is not
read.

## [0.3.2] — 2026-08-27

### Fixed

- **`files.*` on Azure**, listed as supported since `0.2.0` and **404** in
  practice. `AzureTransport` rewrites the paths it knows — chat, responses,
  models — and forwards the rest untouched, so every file call went out as
  `/v1/files`, which Azure does not serve. v0.1 never hit this because the
  `AzureOpenAI` SDK built `/openai/files?api-version=…` on its own; without the
  SDK the rewrite has to be written down.

  `/files` and `/files/{id}` now land under `/openai` with the inference
  api-version, like the responses surface: **no deployment in the path**, since a
  file is not scoped to one. Method and body pass through as before, so `create`,
  `list` and `delete` reach the right URL without any translation code — the
  claim `0.2.0` made about Azure holds again.


## [0.3.1] — 2026-08-19

### Added

- **The usage mappers are public**, one per surface:
  `decodeGenerateUsage`, `decodeInteractionUsage`, `decodeChatUsage` and
  `decodeResponsesUsage`, exported from the root and from
  `@axium-lab/helix/dialects`. Each takes the provider's usage object as `unknown`
  and returns `HelixUsage | undefined` — vocabulary translation, nothing else.

  A proxy that forwards a provider's stream **verbatim** never builds a
  `DecodedRequest`, so it cannot reach this translation through `decodeResponse`,
  and going through `decodeRequest` to get one is worse than not trying: it throws
  on requests the proxy is forwarding fine — an interaction launched with `agent`
  instead of `model` — and a `catch` around the accounting then loses the whole
  request's spend. The consequence was one endpoint reporting the same spend in
  three vocabularies depending on the verb: `{input_tokens, output_tokens,
  total_tokens}` without a stream, `{promptTokenCount, candidatesTokenCount,
  totalTokenCount}` streaming `gemini.generate`, and `{total_tokens,
  total_input_tokens, …}` streaming `gemini.interactions`.

  `undefined` means **no usage object was reported**, deliberately distinct from
  zero: a stream the client cut before the usage frame must not be logged as
  `{0,0,0}`, which is indistinguishable from a free call. An object that reports
  nothing still decodes to `{0,0,0}`.

  Free functions rather than a method on `Dialect`. A new method would break every
  third-party dialect, which `WireSurface`'s open arm invites — but the stronger
  reason is that `Dialect` is per *dialect* while these vocabularies are per
  *surface*: one method could not tell `gemini.generate` from `gemini.interactions`
  without a discriminator the caller has already resolved.

  This also collapses a duplication the library carried regardless. The same
  translation existed **seven times, all private**, and the signatures had already
  drifted: `stream.interactions.ts` returned `HelixUsage | undefined` while the
  other six returned zeros. They are now four functions in
  `src/dialects/gemini/usage.ts` and `src/dialects/openai/usage.ts`, with
  `tests/unit/dialects/usage.test.ts` as the table that keeps them agreeing.

  Requested by Axium while mounting streaming behind its `/gemini` door, where the
  response is not translated as a matter of product design.

- **`HelixUsage.input_tokens_details.tool_use_tokens`**, and `emptyUsage()`.

  Gemini reports tool-use tokens on both surfaces — `toolUsePromptTokenCount` on
  `generateContent`, `total_tool_use_tokens` on Interactions — and all four
  decoders used to drop the count, so nothing in the IR could attribute that
  spend. It sits under the **input** details because that is how Google counts it:
  "the number of tokens in the results from tool executions, which are provided
  back to the model as input". It earns a place in the IR, where the per-modality
  arrays did not, because `generateContent`'s documented `totalTokenCount` is the
  sum of prompt, candidates, tool-use **and** thoughts — so without it the gap
  between `input_tokens + output_tokens` and `total_tokens` has no name. On
  Interactions the count is already inside the total rather than added to it.

  The three Gemini `encodeUsage` functions emit it again on the way out, so a
  round trip preserves it. OpenAI reports no equivalent on either surface, so the
  gemini → openai direction drops it — recorded as `Dropped` in
  `docs/mapping.html`.

  `emptyUsage()` builds the zero `HelixUsage` that the required field needs; it is
  a factory rather than a shared constant because the decoders build their result
  by mutation.

### Fixed

- **A chat stream no longer loses `cached_tokens` and `reasoning_tokens`.** The
  usage-only chunk that arrives when `stream_options.include_usage` was set was
  mapped inline in `openai/stream.ts`, copying the three totals and nothing else,
  while the non-streaming decoder in the same dialect read
  `prompt_tokens_details` and `completion_tokens_details` too. Same provider, same
  fields on the wire, two different IRs depending on whether you streamed. It now
  goes through `decodeChatUsage` like everything else. The bytes Helix writes do
  not change — the stream encoder still omits the details — only the IR the SDK
  and the accumulator see.

  Found while deduplicating the usage mappers; nothing reported it, which is the
  point of removing the seventh copy.

- **`GeminiTransport` no longer hijacks a proxied upload.** `send()` took over
  every path starting with `/upload/` to run the resumable exchange itself, and
  demanded a `MultipartBody` to do it. That is right for a caller handing over a
  file as data — the SDK — but wrong for a proxy: a client that already speaks
  Google's protocol sends its own `X-Goog-Upload-Command: start` with JSON
  metadata, and got `invalid_request: "A Gemini file upload requires a multipart
  body."` from a transport that should have forwarded it.

  The interception is now conditional on the body actually being multipart, so a
  raw envelope passes straight through to `super.send()`. Nothing changes for the
  SDK, which always builds one.

  Found while mounting the Files API behind Axium's `/gemini` door, where both
  steps of the upload are forwarded verbatim.

### Known limitations

- **The three streaming `encodeUsage` paths still drop the detail buckets.**
  `gemini/stream.encode.ts` and `openai/stream.encode.ts` write only the three
  totals, and `gemini/stream.encode.interactions.ts` is still a literal copy of
  the encoder in `response.interactions.ts`. Left alone on purpose: unifying them
  changes bytes that clients already receive, so it wants its own change rather
  than riding along with a decode-side deduplication.

- **`ResponseAccumulator` replaces usage rather than merging it.** `usage` on a
  `response.delta` overwrites what came before, so a count arriving on any delta
  but the last one is lost. Fine for every provider we have seen, which sends the
  whole object in one frame, but it is an assumption and not a guarantee.

## 0.3.0 — 2026-08-15

> **On the name.** This endpoint is what Google used to call **Vertex AI**. Google
> is retiring that name, and its own service already says so — a 404 from it
> points at `docs.cloud.google.com/gemini-enterprise-agent-platform/`. The library
> follows, which also restores the name v0.1 used (`provider: 'gemini-enterprise'`,
> see `[0.1.0]` below) and the one llm-mock has served under all along. The hosts
> still read `aiplatform.googleapis.com`; that is Google's business, not ours.

### Added

- **Gemini Enterprise**, as `GeminiEnterpriseTransport` — a fifth endpoint over
  the existing `gemini` dialect. It answers `generateContent` byte-identically to
  Google AI Studio, so generation, streaming and error mapping needed **no
  translation code at all**: the transport rewrites paths and mints a token, and that is the whole
  of it.

  It is also the first real test of the warning in `transport.ts` about
  collecting body-reading exceptions, and it **passes**. Azure has to reach into
  `body.model` to find its deployment; this one reads nothing, because the
  `gemini` dialect already puts the model in the URI.
  `grep "req\.body" src/transports/gemini-enterprise.ts` returns nothing, which is
  the claim in one line.

- **`GoogleAuth`**, the OAuth exchange, exported in its own right. Four ways to
  get a token, resolved in order: a static `accessToken`, a `getAccessToken()`
  callback, a service account key, or the GCE/Cloud Run metadata server. The JWT
  is signed with `crypto.subtle` and cached until expiry behind a single in-flight
  promise, so concurrent requests mint once rather than once each.

  **This added no dependency.** `crypto.subtle` is a platform global, not a
  package — worth saying, because "we added OAuth" usually means otherwise.

- **Files, backed by Google Cloud Storage.** Gemini Enterprise has no Files API;
  configure `bucketUri` and `files.*` reads and writes objects instead, with ids
  that are `gs://bucket/object`. Since the `gemini` dialect already maps `file_id`
  ⇄ `fileUri`, such an id is usable in a generation request whether or not it came
  from Helix — so uploading through Helix is a convenience, not a requirement.

  This needs `@google-cloud/storage`, the package's **first and only
  `optionalDependency`**. It is loaded by a dynamic `import()` reached only when a
  bucket is configured, and marked external in `tsup` so it is not inlined —
  without that it bundled 1.9 MB into `transports/index.js` for every consumer,
  including those who only use OpenAI. Missing, it throws a message naming the
  fix.

### Changed

- **`stripModelPrefix` now strips two extra namings** of a model —
  `publishers/{publisher}/models/…` and the fully qualified
  `projects/{p}/locations/{l}/publishers/{publisher}/models/…` — for any
  publisher, not just `google`. Ids that previously survived one of those prefixes
  intact now come back bare. **This is the breaking change behind the minor
  bump**, and it is the intended behaviour: the IR stores bare ids so `model` is
  comparable across providers.

- **`decodeModelList` accepts a `publisherModels` envelope** as well as `models`.
  Gemini Enterprise names the collection after what it holds; AI Studio after the
  resource. The encoder is unchanged and still emits only the AI Studio shape,
  which is deliberate: a proxy fronting it serves clients that speak that shape,
  since no client speaks "Enterprise" as a format distinct from Gemini. Reasoned
  in the header of `src/dialects/gemini/models.ts`, including why a `WireSurface`
  cannot express this and when it would become the right answer.

### Verified against live Gemini Enterprise, 2026-08-15

Two quirks that only a real project could settle, and that the `0.2.0` notes
below correctly said were unverifiable without credentials:

- **The model catalogue is global and pinned to `v1beta1`.**
  `GET /v1beta1/publishers/google/models` answers 200; the same path on `v1`
  answers **404**, and so does the project- and location-qualified form on either
  version. Inference is the opposite: it is billed to a project in a region and
  works on `v1`. The two are told apart by the `:verb` suffix, which is Google's
  own distinction between an operation and a resource. This is the same shape as
  Azure's hardcoded `DEPLOYMENTS_API_VERSION` (ADR-0004), and gets the same
  treatment. **Do not "modernise" it without checking against a live project.**
- **Model availability is per project *and* per region.** An id in the public
  catalogue can still 404 for a given project, which reads exactly like a routing
  bug and is not one. Hence `HELIX_GEMINI_ENTERPRISE_MODEL` in the integration
  tier.

The service-account JWT flow, the regional host, streaming, and the Cloud Storage
file lifecycle were all exercised end to end against Google. Cloud Storage
failures are mapped to `HelixError`, including the trap where an `accessToken`
authenticates the model endpoint but cannot be handed to the Storage client,
which otherwise surfaces as an opaque ADC error.

### Not implemented

- **Anthropic** — neither dialect nor transport. `dialects.anthropic` does not
  compile.
- **Bedrock**, and the `embeddings` / `batches` / `images` / `audio` /
  `fine-tuning` surfaces.
- **The Interactions surface on Gemini Enterprise**, which the service does not
  serve — `GeminiEnterpriseTransport` reports `responseState: false` and refuses
  those calls with a message pointing at `GeminiTransport`.

## 0.2.1 — 2026-08-14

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

## 0.2.0 — 2026-08-10

**`0.2.0` is a complete rewrite.** v0.1 is preserved in git history under
[`old_code/` at `51aa202`](https://github.com/axium-lab/helix/tree/51aa202/old_code)
as a reference map of provider quirks; it is neither compiled nor tested. See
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
    round trip works, which it does not on `generateContent`.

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
  *(Resolved in `0.3.0`, where it ships under the product's current name, Gemini
  Enterprise: both were verified against a live project, and the signing needed no
  dependency.)*
- **Bedrock**, and the `embeddings` / `batches` / `images` / `audio` / `fine-tuning`
  surfaces.

### Known limitations

- File uploads are held in memory; there is no streaming upload.
- Model names are not translated between providers — that is a policy decision for
  the caller.
- `HelixResponse` has no `passthrough`; provider extras on a response survive only
  in `metadata.raw`.

## 0.1.0 — frozen on `main`

Never published. Preserved in git history under
[`old_code/` at `51aa202`](https://github.com/axium-lab/helix/tree/51aa202/old_code),
with 8 ADRs in `old_code/docs/adr/`.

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

## 0.0.1 — 2026-04-29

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

[Unreleased]: https://github.com/axium-lab/helix/compare/v0.4.4...HEAD
[0.4.4]: https://github.com/axium-lab/helix/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/axium-lab/helix/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/axium-lab/helix/compare/v0.4.0...v0.4.2
[0.4.0]: https://github.com/axium-lab/helix/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/axium-lab/helix/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/axium-lab/helix/releases/tag/v0.3.1
