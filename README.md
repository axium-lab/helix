![helix: one request shape for every LLM provider](.github/assets/banner.png)

# Helix

[![npm version](https://img.shields.io/npm/v/@axium-lab/helix)](https://www.npmjs.com/package/@axium-lab/helix)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Bundle size](https://img.shields.io/bundlephobia/minzip/@axium-lab/helix)](https://bundlephobia.com/package/@axium-lab/helix)
[![Dependencies](https://img.shields.io/badge/dependencies-0-e5534b)](package.json)

Translation between LLM wire formats, plus a provider-agnostic SDK.

**A single npm package, with no server and no process of its own.** It gets
imported. The parent project, **Axium**, is what exposes HTTP.

> **This is the rewrite.** v0.1 was a completely different codebase, kept only as
> a map of provider quirks. It is no longer in the tree: the last commit that carried
> it under `old_code/` is `51aa202`, so `git show 51aa202:old_code/<path>` reaches
> any file of it. See [Why v0.1 is kept](#why-v01-is-kept).

---

## What works, and what does not

The honest version. Every ✅ is exercised by the test suite, but **the suite is
mostly unit and mock**. Only four endpoints have ever been called for real from
these tests — OpenAI, Anthropic, Gemini and Gemini Enterprise, each with a
handful of cheap calls — and that tier self-skips without credentials. Anything else marked ✅ is
"the request we build looks right", which is weaker: the Azure Files rewrite was
✅ for two releases while returning 404 in practice (see `CHANGELOG.md`, 0.3.2).

### Dialects

A dialect is a wire format Helix can both read and write.

| Dialect | Status | Surfaces |
|---|---|---|
| **`openai`** | ✅ generation, streaming, models, files · ❌ **stored responses** | `/v1/chat/completions` and `/v1/responses` |
| **`gemini`** | ✅ `generateContent` complete · ⚠️ Interactions with gaps | `generateContent` / `streamGenerateContent`, and the **Interactions API** |
| **`anthropic`** | ✅ generation, streaming, models, files · ❌ stored responses (the API has none) | `/v1/messages`, and `/v1/models/{m}:rawPredict` as the opt-in **Vertex surface** |

Two things the `openai` dialect does **not** do yet, both loud rather than silent:

- **`responses.get` / `.cancel` / `.delete` throw `server_error`**, even though
  `/v1/responses` serves all three. Note that `OpenAITransport` and
  `AzureTransport` still report `capabilities.responseState: true` — the
  capability describes the endpoint, and the dialect has not caught up with it.
- **No explicit target surface.** `encodeOptions.surface` is read by the `gemini`
  and `anthropic` dialects only; this one infers its surface from the source, so "translate this
  Gemini request to `/v1/responses` specifically" is not expressible.

Gemini's [Interactions API](https://ai.google.dev/gemini-api/docs) — the surface
Google recommends for new work — is opt-in, so existing callers keep the behaviour
they have:

```ts
new Helix({
  transport: new GeminiTransport({ apiKey }),
  encodeOptions: { surface: 'gemini.interactions' },
});
```

It adds stored responses (`helix.responses.get` / `.cancel` / `.delete`,
`store`, `background`, `previous_response_id`) and `reasoning.effort` maps
directly onto `thinking_level`. Four things to know before switching:

- **It exposes no sampling controls.** `temperature`, `top_p`, `top_k`, `n` and the
  penalties do not exist on this surface; each one warns when dropped.
- **Multi-turn tool use needs the whole assistant turn replayed**, reasoning
  included — the signature it carries is validated server-side.
- **Agent interactions are refused**, not downgraded: `agent`, `agent_config` and
  `max_total_tokens` have no IR representation, so `decodeRequest` throws.
- **Native tools do not translate.** `google_search`, `code_execution`,
  `url_context`, `file_search`, `google_maps` and `mcp_server` survive a
  same-surface round trip through `passthrough` and are dropped with a warning
  when the target is another dialect.

The `anthropic` dialect speaks the Messages API — the one wire format that
reaches four endpoints (Anthropic itself, Claude in Microsoft Foundry, Claude on
Vertex AI, Claude on Bedrock). The first three have a transport today; see
[Anthropic](#anthropic) for what the dialect does and does not carry.

### Endpoints

An endpoint is *where* a request goes. Several share one dialect, which is the
point of separating the two.

| Transport | Dialect | Generation | Streaming | Models | Files | Tested against |
|---|---|---|---|---|---|---|
| `OpenAITransport` | `openai` | ✅ | ✅ | ✅ | ✅ | llm-mock, and live (`responses.create`, `test.connection`) |
| `AzureTransport` — **Azure OpenAI, deployments API**, key or Entra ID | `openai` | ✅ | ✅ | ✅ | ✅ | mocked `fetch` in the repo; live by the team |
| `FoundryOpenAITransport` — **Microsoft Foundry, `/openai/v1` route**, key or Entra ID | `openai` | ✅ | ✅ | ✅ | ✅ | llm-mock (bearer); live suite self-skips without a resource |
| `OpenAICompatibleTransport` | `openai` | ✅ | ✅ | ⚠️ | ⚠️ | llm-mock |
| `GeminiTransport` | `gemini` | ✅ | ✅ | ✅ | ✅ | llm-mock, and live (`responses.create`, translated request) |
| `GeminiEnterpriseTransport` | `gemini` | ✅ | ✅ | ✅ | ⚠️ via Cloud Storage | llm-mock, and live (token, models URL, streaming, files) |
| `AnthropicTransport` | `anthropic` | ✅ | ✅ | ✅ | ✅ | llm-mock, and live (`responses.create`, streaming, translated request, models) |
| `FoundryAnthropicTransport` — **Claude in Microsoft Foundry**, key or Entra ID | `anthropic` | ✅ | ✅ | ❌ no Models API there | ⚠️ per `hosting` | llm-mock; live by the team |
| `VertexAnthropicTransport` — **Claude on Vertex AI**, needs `encodeOptions.surface: 'anthropic.vertex'` | `anthropic` | ✅ | ✅ | ❌ no Models API there | ❌ no Files API there | **mocked `fetch` only** — never a live project |
| **Bedrock** | `anthropic` | ❌ not planned | | | | |

Authentication is a key wherever the vendor issues one, plus OAuth where it offers
it: Google on Gemini Enterprise and Vertex, which take no key at all (below), and **Microsoft Entra ID on the three
Azure transports** — a service principal, a token, a callback, or the host's managed
identity. Neither needs a dependency.

#### Doors × dialects

The table above is by transport. This one is by **door** — every place you might
want to send a request — and it makes the point of the two axes visible: many
doors, **three wire formats**. Everything is 3 dialects × N transports.

| Door | Dialect it speaks | Auth | Transport in Helix | Status |
|---|---|---|---|---|
| OpenAI, official | `openai` | bearer key | `OpenAITransport` | ✅ live-tested |
| OpenAI-compatible (DeepSeek, Perplexity, Groq, Ollama, OpenRouter, vLLM…) | `openai`, partially | bearer key, or none | `OpenAICompatibleTransport` | ✅ generation; models and files vendor-dependent |
| Azure OpenAI, deployments API | `openai` | `api-key`, or Entra ID | `AzureTransport` | ✅ unit-tested; live by the team |
| Microsoft Foundry, `/openai/v1` route (GPT, Grok, DeepSeek, Llama, MAI…) | `openai` | `api-key`, or Entra ID | `FoundryOpenAITransport` | ✅ unit + llm-mock (bearer); live suite self-skips |
| Claude in Microsoft Foundry | `anthropic` | `x-api-key`, or Entra ID | `FoundryAnthropicTransport` | ✅ unit + llm-mock; live by the team |
| Gemini, AI Studio | `gemini` | `x-goog-api-key` | `GeminiTransport` | ✅ live-tested |
| Gemini Enterprise (Vertex AI) | `gemini` | Google OAuth | `GeminiEnterpriseTransport` | ✅ live-tested |
| Claude on Vertex AI (Google managed) | `anthropic`, on its `anthropic.vertex` surface | Google OAuth | `VertexAnthropicTransport` | ✅ unit-tested only, never live |
| Claude Models on Google Cloud (Anthropic managed) | `anthropic` | Google OAuth | — | ❌ transport missing: the Messages API behind `claude.googleapis.com/…/workspaces/{ws}/invoke` |
| Anthropic, official | `anthropic` | bearer key, or `x-api-key` | `AnthropicTransport` | ✅ live-tested |
| Claude on Bedrock | `anthropic`, Bedrock URL layout | AWS SigV4 | — | ❌ not planned |

Two things this table says that the one above does not:

- **The `anthropic` dialect opens four doors at once** — Anthropic itself, Claude
  in Foundry, Claude on Vertex and Bedrock. Three are open; Bedrock is not
  planned.
- **Vertex changes the body, so it is a surface, not a transport exception.** On
  Vertex the model goes in the URL, the body carries `anthropic_version` instead
  of the header, and streaming is a verb. A transport editing the payload would
  have been the third body-reading exception the
  [design principle](#the-design-principle) warns about. Instead the `anthropic`
  dialect gained an opt-in `anthropic.vertex` surface — the same mechanism as
  `gemini.interactions` — and `VertexAnthropicTransport` reads nothing. Bedrock
  would follow the same shape.

"Azure Foundry" is not one door but three: the v1 route above, Claude, and a
`/models` inference API that Microsoft is retiring. Details follow.

#### Azure and Microsoft Foundry

Three transports, no translation in any of them. `AzureTransport` is ~100 lines:
it adds the `api-key` header, appends `?api-version=`, and rewrites four path
families from OpenAI's layout to the **deployments API** — the oldest of the
surfaces a Microsoft resource exposes today. `FoundryOpenAITransport` is shorter
still: the **v1 route** is OpenAI's layout under an `/openai` prefix, so the
transport is that prefix plus a credential. `FoundryAnthropicTransport` does the
same for `/anthropic`. Everything else is the `openai` or `anthropic` dialect,
unaware it is talking to Microsoft.

Microsoft has since folded Azure OpenAI into **Microsoft Foundry** (formerly Azure
AI Foundry). One Foundry resource serves several doors, each landing differently
on Helix's two axes:

| Door | Route | Dialect | Helix today |
|---|---|---|---|
| Azure OpenAI, deployments API | `/openai/deployments/{d}/…?api-version=` | `openai` | ✅ `AzureTransport` |
| Azure OpenAI **v1** — the one Microsoft recommends; no `api-version`, model in the body; serves the whole catalogue but Claude | `/openai/v1/…` | `openai` | ✅ `FoundryOpenAITransport` |
| Claude in Microsoft Foundry | `/anthropic/v1/messages` | `anthropic` | ✅ `FoundryAnthropicTransport` |
| Foundry Models inference | `/models/…?api-version=` | its own | ❌ not planned — Microsoft itself redirects to `/openai/v1` |
| Foundry Agent Service | `{project}/openai/v1/responses`, agents, threads | — | ❌ a different plane, not generation |

There is no `FoundryTransport` because Foundry is not one wire format: a transport
answers `dialect` with a single value, and these doors need two. The honest shape
is one transport per door, which is what the three are.

**What you can do with a Foundry resource right now**

- `AzureTransport` against the deployments API, with a key or with Entra ID:
  chat, streaming, deployment listing and files. Microsoft documents this route
  for OpenAI models; in practice a Foundry resource serves other vendors'
  deployments through it too (Grok, verified against a real resource).
- `FoundryOpenAITransport` against the v1 route, with a key or with Entra ID:
  every model in the catalogue that is not Claude, through the unmodified
  `openai` dialect. The transport prefixes `/openai` and rewrites nothing, so a
  path the dialect has no operation for — `/v1/embeddings`, `/v1/responses/{id}`,
  `/v1/files/{id}/content` — is forwarded as-is. **That makes it the transport
  for a pass-through proxy**; the deployments door can only forward what it knows
  how to rewrite. The route is also served by a classic `openai.azure.com` host.

  ```ts
  new FoundryOpenAITransport({
    resource: '<resource>', // → https://<resource>.services.ai.azure.com
    apiKey,                 // sent as `api-key`
  });
  ```

- `FoundryAnthropicTransport` against the `/anthropic` door, with a key or with
  Entra ID: generation and streaming for **Claude deployments**, through the
  unmodified `anthropic` dialect. Verified against llm-mock's `/anthropic/v1` —
  the same prefix a real resource serves, with `x-api-key` and with a bearer.

  ```ts
  new FoundryAnthropicTransport({
    resource: '<resource>', // → https://<resource>.services.ai.azure.com
    apiKey,                 // sent as `x-api-key`
    hosting: 'azure',       // the default; 'anthropic' turns `capabilities.files` on
  });
  ```

**Microsoft Entra ID**, on `AzureTransport`, `FoundryOpenAITransport` and
`FoundryAnthropicTransport`.
Leave `apiKey` out and the transport sends `Authorization: Bearer` instead,
minted by `AzureAuth` in one of four ways — the same four as Google's, without
the cryptography:

```ts
const where = { resource: '<resource>' };

// A service principal: tenant, client id and secret. One POST, no JWT.
new FoundryAnthropicTransport({ ...where, credentials: { tenantId, clientId, clientSecret } });

// A token you already have — `az account get-access-token --scope https://ai.azure.com/.default`.
new FoundryAnthropicTransport({ ...where, accessToken });

// Delegation: anything @azure/identity can do, Workload Identity on AKS included.
const credential = new DefaultAzureCredential();
new FoundryAnthropicTransport({
  ...where,
  getAccessToken: async () => {
    const t = await credential.getToken('https://ai.azure.com/.default');
    return { token: t.token, expiresAt: t.expiresOnTimestamp };
  },
});

// Nothing: the host's managed identity. IMDS on a VM; the IDENTITY_ENDPOINT the
// platform publishes on App Service, Functions and Container Apps.
new FoundryAnthropicTransport(where);
```

The scope is the transport's — `https://ai.azure.com/.default` for the two
Foundry doors, `https://cognitiveservices.azure.com/.default` for `AzureTransport` —
and `scope` overrides it. A key **and** an Entra credential together is refused in the
constructor. Nothing configured is not an error: it is the managed identity path,
and off Azure it fails at the first request with a message naming the other
three ways in. The managed identity probe has a one-second timeout, because
`169.254.169.254` hangs rather than refuses when there is no Azure behind it.

Not covered: AKS Workload Identity and Azure Arc natively (both read files; go
through `getAccessToken`) and certificate-based service principals. In the repo,
Entra runs as unit tests with a mocked `fetch` and as the mock tier with a static
bearer; the live suite self-skips without a resource.

**What you cannot do**

- **List models on the Claude door.** Microsoft documents no Models API there, so
  `capabilities.models` is `false` and `test.connection()` — which lists models —
  answers `false` even with a working key.
- **Use Agent Service**, agents or threads.

**Specifics of `AzureTransport`**

- The deployment name is read from `body.model` (or pinned with `deployment`),
  which is the documented exception to "a transport never reads a payload".
- `/v1/responses` is rewritten to `/openai/responses` **without** a deployment in
  the path. Microsoft documents the Responses surface under `/openai/v1/responses`
  only; this rewrite has not been checked against a live resource. Prefer
  `FoundryOpenAITransport` for the Responses surface.
- `models.list` goes to `/openai/deployments` with `api-version=2023-03-15-preview`
  hardcoded (see [Why v0.1 is kept](#why-v01-is-kept)).
- Files go to `/openai/files` with the inference `api-version`. Unit-tested,
  not live-tested.
- `responses.get` / `.cancel` / `.delete` would 404 even once the `openai` dialect
  implements them: `/v1/responses/{id}` is not among the rewritten paths.
- Any `authorization`, `x-api-key` or `api-key` that arrived on the envelope is
  stripped before ours is added — in key mode too, which closes a gap that
  predates Entra support: a proxied client's `Authorization` used to travel on.
- No live test exists. Everything above is "the URL we build looks right".

**Specifics of `FoundryAnthropicTransport`**

- Takes `resource` (the bare name) **or** `baseUrl`, never both — the same rule as
  Anthropic's Foundry SDK. A `baseUrl` ending in `/anthropic` or `/anthropic/v1`,
  the forms the SDK and the portal show, is accepted and trimmed, because the
  transport prefixes `/anthropic` to every path itself.
- `body.model` is the **deployment name**, which the portal defaults to the model
  id. The transport never reads it: Foundry takes it from the body, so this one
  needs no exception to "a transport never reads a payload".
- `hosting` is where Microsoft runs the deployment, chosen in the portal:
  `'azure'` (the default, and theirs) has no Files API, so `capabilities.files`
  is `false` and a file operation is refused with `invalid_request` before any
  bytes leave; `'anthropic'` reports `true`. Nothing is verified either way.
- `apiVersion` and `betas` work as on `AnthropicTransport`. There is no
  `workspaceId`, which is a concept of Anthropic's own API.
- Any `authorization`, `x-api-key` or `api-key` that arrived on the envelope is
  stripped before ours is added.
- Foundry sends none of Anthropic's `anthropic-ratelimit-*` headers; its request
  ids are `request-id` and `apim-request-id`.

#### Claude on Vertex AI

Google's "Claude Models on Google Cloud (Google managed)": the same publisher
endpoints Gemini Enterprise uses, with `anthropic` as the publisher. Two pieces,
because Vertex changes the request body and a transport must not:

```ts
new Helix({
  transport: new VertexAnthropicTransport({
    projectId, location: 'global', credentials, // or accessToken / getAccessToken
  }),
  encodeOptions: { surface: 'anthropic.vertex' }, // required — see below
});
```

- **`anthropic.vertex` is a surface of the `anthropic` dialect**, opt-in like
  `gemini.interactions`. It emits `POST /v1/models/{model}:rawPredict`
  (`:streamRawPredict` when streaming), drops `model` from the body, writes
  `anthropic_version: 'vertex-2023-10-16'` as a field (`passthrough.anthropic_version`
  overrides it) and no `anthropic-version` header. Responses and SSE events are
  the Messages ones, decoded by the same code. The dialect also *recognises* the
  surface on the way in, so a proxy can translate from a Vertex-shaped request.
- **The surface is required.** Without it the dialect emits `/v1/messages`,
  which Vertex does not serve; the transport refuses that path before the
  network with the option named in the message, rather than forwarding it to a
  404 that would look like a routing bug.
- **The transport reads nothing.** It carries `/v1/models/{m}:verb` over to
  `/v1/projects/{p}/locations/{l}/publishers/anthropic/models/{m}:verb` — the
  same move Gemini Enterprise makes — and mints the OAuth token with the
  `GoogleAuth` both transports share, along with the host table in
  `src/transports/google/endpoint.ts`.
- **`location`** is `global` (what Google and Anthropic recommend), `us`/`eu` or
  a region; regional endpoints serve Claude Sonnet 4.6 and earlier only. Model
  ids earlier than Claude 4.6 take `@` before the snapshot date on Vertex
  (`claude-haiku-4-5@20251001`); the dialect URL-encodes it.
- **`models: false`, `files: false`, `responseState: false`.** Google documents
  no Models API, no Files API and no Batches for Claude on Vertex; those routes
  are refused before any bytes leave. `test.connection()` therefore reads `false`.
- **Never run against a real project.** Unit-tested with mocked `fetch` only;
  the live suite reuses the Gemini Enterprise service account and runs when
  `HELIX_VERTEX_ANTHROPIC_MODEL` is set, which needs Claude enabled in that
  project's Model Garden.

Not this transport: **Claude Models on Google Cloud (Anthropic managed)**, the
Messages API verbatim behind `claude.googleapis.com/v1/projects/{p}/locations/global/workspaces/{ws}/invoke`,
with Google OAuth and the full Claude API (models, files, batches). That is a
Foundry-shaped transport — prefix and credential, no surface — and is not
written yet.

#### Anthropic

`AnthropicTransport` is as short as `OpenAITransport`: a bearer key, the base URL,
and three optional headers. The dialect is where the decisions live.

```ts
new AnthropicTransport({
  apiKey,
  apiVersion?,   // overrides the `anthropic-version` the dialect writes
  betas?,        // `anthropic-beta`, joined with commas
  workspaceId?,  // `anthropic-workspace-id`, for a key not scoped to one workspace
});
```

- **The dialect writes `anthropic-version: 2023-06-01`**, not the current
  `2026-10-21`. On the newer version `temperature`, `top_p` and `top_k` are a 400
  on every model, and a translated OpenAI or Gemini request routinely carries one.
  Every endpoint the dialect reaches behaves the same on both versions. Set
  `apiVersion` on the transport to opt in, and strip the three yourself.
- **Current models reject sampling parameters anyway.** Measured 2026-11-02:
  `claude-haiku-5-5` answers `400 "temperature is deprecated for this model"`
  to a non-default value even on `2023-06-01`. The dialect sends what it was
  given; that rule belongs to the model, and a caller targeting a Claude 5.x
  model leaves them out. Older models (Haiku 4.5, Sonnet 4.6) still take them.
- **`max_tokens` is required** and the IR's `max_output_tokens` is not. A request
  without one goes out with `8192` and a `lossy_conversion` warning.
- **`input_tokens` counts only uncached tokens** on this wire. The IR adds the
  cache creation and cache read counts back in, so `input_tokens` means the same
  thing it means on OpenAI and Gemini, and `cached_tokens` reports the reads.
- **Thinking blocks round-trip with their `signature`**, and a
  `redacted_thinking` block becomes a reasoning part with no `text` at all. A
  reasoning part *without* a signature (one that came from OpenAI) is dropped
  with a warning rather than sent, because Anthropic rejects it.
- **A refusal has no text block.** When `stop_details.explanation` is present it
  becomes an `OutputRefusal` part, so an OpenAI client still gets words.
- **Two stop reasons had no IR word.** `model_context_window_exceeded` now has one
  (`context_window_exceeded`); `pause_turn` decodes as `end_turn` with
  `status: "incomplete"`, and the exact value is in `metadata.raw`.
- **Files need no beta header on the real API** but llm-mock still demands
  `files-api-2025-04-14`; the mock tier passes it through `betas`. Both list
  envelopes decode. There is no `purpose` on this wire, so it is dropped with a
  warning.
- **Not carried:** server and Anthropic-defined tools (`web_search_*`,
  `bash_*`, `code_execution_*`…), server tool result blocks and citations,
  per-block `cache_control`, and the `anthropic-beta` header of an inbound
  request; a streamed thinking signature reaches `response.done` only. These, with
  `pause_turn` above, are the six known gaps listed at the bottom of
  `src/dialects/anthropic/index.ts`.

⚠️ **OpenAI-compatible vendors** (Groq, Ollama, OpenRouter, vLLM…) implement the
generation surface reliably and the rest inconsistently. Declare what yours
supports and `helix.capabilities` will report it truthfully:

```ts
new OpenAICompatibleTransport({
  baseUrl: 'https://api.groq.com/openai/v1',
  apiKey,
  capabilities: { files: false, models: false },
});
```

⚠️ **Gemini Enterprise** — the product Google used to call **Vertex AI** — **has
no Files API.** `GeminiEnterpriseTransport` backs `files.*` with Google Cloud
Storage when you give it a bucket, and reports `capabilities.files: false` when
you do not. Ids are `gs://bucket/object`, which the `gemini` dialect already
accepts as a `file_id` — so you can also skip uploads entirely and reference an
object you put there yourself.

Gemini Enterprise authenticates with OAuth rather than a key, in four ways:

```ts
const where = { projectId, location: 'us-central1' };

// A service account key. Helix signs the JWT itself — no extra dependency.
new GeminiEnterpriseTransport({ ...where, credentials });

// A token you already have.
new GeminiEnterpriseTransport({ ...where, accessToken });

// Delegation, for Workload Identity Federation or impersonation.
new GeminiEnterpriseTransport({ ...where, getAccessToken });

// Nothing: the GCE/Cloud Run metadata server. How this runs on Google's compute.
new GeminiEnterpriseTransport(where);
```

Files need `credentials` or ADC specifically: the Storage client mints its own
token and takes a key, so an `accessToken` authenticates the model endpoint but
not Storage.

### Operations

| Operation | Status |
|---|---|
| `responses.create` | ✅ |
| `responses.stream` | ✅ decoding and encoding, in both directions |
| `responses.get` / `cancel` / `delete` | ✅ Gemini Interactions only · ❌ `openai` dialect throws `server_error` · ❌ `anthropic` throws `invalid_request` (nothing is stored) |
| `models.list` / `models.get` | ✅ |
| `files.create` / `get` / `list` / `delete` | ✅ |
| `test.connection` | ✅ |
| `embeddings`, `batches`, `images`, `audio`, `fine-tuning` | ❌ out of scope for v1 |

### Known limitations

- **File uploads are held in memory.** `file` takes a `Uint8Array`, or a string
  holding the contents themselves (not a path); there is no streaming upload. Gemini's own limit for a single-chunk upload is around 20 MB.
- **Model names are not translated.** Sending an OpenAI request to Gemini produces
  a Gemini-shaped call for `gpt-4o-mini`. Choosing an equivalent model is a policy
  decision and belongs to the caller.
- **`HelixResponse` has no `passthrough`.** Unlike requests, provider extras on a
  response (`system_fingerprint`, `logprobs`) survive only inside `metadata.raw`.

---

## Install

Published publicly on npm — no registry configuration and no token needed:

```bash
npm install @axium-lab/helix
```

Node 22 or newer; ESM and CJS builds both ship.

---

## What it is for

Two use cases from one engine:

1. **Dialect translation.** Convert a request in one provider's format into
   another's, and the response back. Helix exposes the functions; **Axium** mounts
   them on HTTP routes so a client only changes its `baseURL`.
2. **Provider-agnostic SDK.** A facade that also normalises `models` and `files`,
   which LangChain does not cover.

```ts
import { Helix, OpenAITransport } from '@axium-lab/helix';

const helix = new Helix({ transport: new OpenAITransport({ apiKey }) });

const res = await helix.responses.create({
  model: 'gpt-4o-mini',
  instructions: 'Be concise.',
  input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hello.' }] }],
});
```

Swapping the transport is the only edit needed to talk to a different provider.

Full surface in [`API.md`](./API.md); the design explained in
[`CONCEPTS.md`](./CONCEPTS.md). Both are also published as a browsable site under
[`docs/`](./docs) — open `docs/index.html`.

---

## The design principle

**Both use cases are the same engine walked in opposite directions.** Every
dialect is a module with four functions:

| function | translation (used by Axium) | SDK |
|---|---|---|
| `decodeRequest` wire→IR | ✅ | — |
| `encodeRequest` IR→wire | — | ✅ |
| `decodeResponse` wire→IR | — | ✅ |
| `encodeResponse` IR→wire | ✅ | — |

With a central IR this is **N+M** transformers instead of N×M. And because HTTP
lives in Axium, all four are **public API**: breaking that contract is a breaking
change.

The axes are kept apart deliberately:

- A **dialect** knows wire formats and never touches the network.
- A **transport** knows URLs and credentials and never reads a payload.

Which is why `azure` is not a provider but an endpoint speaking the `openai`
dialect — and why adding it required **no translation code at all**.

Two documented exceptions exist, both in transports that must read a body: Azure
needs the deployment name from `body.model` for its URL, and Gemini's file upload
is a two-step resumable exchange. **A third would mean the contract should grow
multi-step operations rather than collect exceptions.**

The corollary, written down when Claude on Vertex AI arrived: **if the JSON body
changes, it is a surface of the dialect, not a transport.** Vertex moves the
model into the URL and the version into the body, so it is `anthropic.vertex`,
opt-in through `encodeOptions.surface`, and its transport reads no byte.

---

## No required runtime dependencies

`package.json` declares no `dependencies`. The provider SDKs are devDependencies
used through `import type` only, to type foreign wire formats without shipping
them — enforced by `verbatimModuleSyntax` and verified at build time by
`scripts/check-dist.mjs`, which fails the build if any of them reaches the emitted
`.d.ts`.

That check matters: a leaked type would turn a devDependency into a peer
dependency for every consumer, and TypeScript gives no warning about it.

**One `optionalDependency`:** `@google-cloud/storage`, which backs `files.*` on
Gemini Enterprise. It is reached through a dynamic `import()` that only runs when
you configure a bucket, and `tsup` marks it external so it is never inlined —
leaving it out of the bundle entirely rather than shipping 1.9 MB to everyone.
Install it if you want files there; otherwise nothing changes for you. Everything
else, OAuth signing included, is plain `fetch` and `crypto.subtle`.

---

## Development

```bash
npm install
npm run typecheck
npm test              # everything
npm run build         # tsup + the dist guard
```

### Tests

| Tier | Against | Network | What it validates |
|---|---|---|---|
| `test:unit` | fixtures on disk | **no** | dialects, the IR, pure logic |
| `test:mock` | [llm-mock](https://github.com/axium-lab/llm-mock) | yes | transports, assembly, real wire shapes |
| `test:integration` | OpenAI, Anthropic, Gemini, Gemini Enterprise, Claude in Foundry, Foundry `/openai/v1`, Claude on Vertex — **not `AzureTransport`** | yes | each suite self-skips without its credentials |
| `test:manual` | real providers | yes | a scratchpad, not a check — **excluded from `npm test` and from CI** |

The manual tier is a **mode, not a directory in the run**: `HELIX_MANUAL=1` makes
the run contain `tests/manual/` and nothing else, and without it those files are
not collected at all — so no CI can reach a scratchpad that spends money. A
positional argument picks one file:

```bash
npm run test:manual                          # the whole tier
npm run test:manual -- structured-output     # one file
```

The unit tier is guarded: **a unit test that reaches the network fails**. Three did
so by accident during development, and each passed for the wrong reason — an auth
failure throws just as convincingly as a missing implementation.

`llm-mock` needs no credentials and costs nothing; it is configured in
[`.env.test`](./.env.test), committed on purpose. Real provider keys go in
`.env.test.local`, which is git-ignored.

---

## Why v0.1 is kept

v0.1 was a different codebase with 8 ADRs, a map of provider quirks paid for
against real APIs. It is not in the tree any more; the last commit that carried it
is `51aa202`, under `old_code/`. Several quirks were carried into this rewrite:

- Azure lists deployments with `api-version=2023-03-15-preview` **hardcoded**:
  newer versions return 404 on that endpoint even when valid for inference
  (ADR-0004). Carried over, **not re-confirmed** by an automated live test in this repo.
- Gemini Files enforces a **fixed 48 h retention**; `purpose` and `expires_after`
  are dropped with an `unsupported_param` warning.
- Gemini Enterprise has no Files API at all, and is fronted by Cloud Storage instead.
- Gemini Enterprise lists publisher models **globally and only on `v1beta1`** — the
  project-qualified path 404s, and so does `v1`. The same shape as Azure's pinned
  api-version above, re-confirmed against a live project on 2026-08-15.
- Eleven error categories with `httpStatus` fallbacks (502 connection, 504 timeout,
  500 otherwise) so an error can be forwarded straight to a client (ADR-0006).

Consult it from git history:

```bash
git show 51aa202:old_code/docs/adr/README.md                          # the ADR index
git show 51aa202:old_code/docs/adr/0004-helix-azure-list-models.md
git show 51aa202:old_code/src/internal/providers/azure/azure.models.ts
```

## Contributing

See [`CONTRIBUTING.md`](./CONTRIBUTING.md). To report a vulnerability, follow
[`SECURITY.md`](./SECURITY.md) instead of opening an issue.

## License

[MIT](./LICENSE) © Axium Lab. Written and maintained by the people listed in
[`AUTHORS`](./AUTHORS).
