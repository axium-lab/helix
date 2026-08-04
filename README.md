# Helix — refactor

> **Branch `refactor`.** Rewrite from scratch. All of v0.1 is frozen under
> [`old_code/`](./old_code) for reference: never compiled, never tested.
> `main` still holds v0.1, working.

Helix is **a single npm package**, with no server and no process of its own. It
gets imported. The parent project, **Axium**, is what exposes HTTP.

## What is being built

Helix covers two use cases from one engine:

1. **Dialect translation** — convert a request in OpenAI/Anthropic/Gemini format
   into any other provider's format, and the response back. Every dialect against
   every other. Helix exposes the functions; **Axium** mounts them on HTTP routes
   so a client only has to change its `baseURL`.
2. **Provider-agnostic SDK** — a facade that takes a provider plus agnostic data
   and also normalises resources LangChain does not cover: `models`, `files`.

## The design principle

**Both use cases are the same engine walked in opposite directions.** Every
dialect is a module with four functions:

| function | translation (inbound, used by Axium) | SDK (outbound) |
|---|---|---|
| `decodeRequest` wire→IR | ✅ | — |
| `encodeRequest` IR→wire | — | ✅ |
| `decodeResponse` wire→IR | — | ✅ |
| `encodeResponse` IR→wire | ✅ | — |

With a central IR this is **N+M** transformers instead of N×M: adding one dialect
enables all of its combinations. v0.1 already had `encodeRequest` +
`decodeResponse` implemented for 4 providers.

**Consequence of HTTP living in Axium:** all four functions are public API, not an
internal detail. Axium imports the dialects to translate inside its routes, so the
`dialects` contract is every bit as public as the SDK facade, and breaking it is a
breaking change.

## v0.1 shortcomings that motivate the rewrite

1. **IR far too thin.** `ResponsesCreateParams` carried 6 fields. Translating
   while discarding `tools`, `top_p`, `seed`, `stop` or `n` silently drops client
   parameters. The IR must be a **superset of the wire**, not an ergonomic
   simplification.
2. **No streaming.** `stream: false` was hardcoded. This is the genuinely hard
   part: Anthropic's `content_block_delta`, OpenAI's chunks and Gemini's differ in
   granularity and ordering. It needs an **event IR**, not just final responses.
   Design it first — it contaminates everything else. Helix exposes a stream of IR
   events; turning them into SSE is Axium's responsibility.
3. **No tool calling.** `OutputItem = OutputMessage` and nothing more.
4. **Conflated axes.** `HelixProviderKind` mixed three different things.
   `azure` = OpenAI dialect + its own auth + its own URL. `gemini-enterprise` =
   Gemini dialect + service account + GCS. The real axis is
   **(wire dialect) × (transport/auth) × (endpoint)**. With bedrock,
   vertex-anthropic, groq and openrouter this explodes combinatorially.
5. **`metadata` with a closed type.** `Partial<Record<HelixProviderKind, unknown>>`
   forced the public type to know the list of providers. It should be
   `{ provider: string; raw: unknown }`.
6. **Third-party SDK dependency.** `openai` and `@google/genai` are fine for an
   SDK, but translating faithfully requires controlling the wire and forwarding
   unknown fields verbatim. Target: raw `fetch`.

## A tension to resolve deliberately

A superset-of-the-wire IR degrades SDK ergonomics. The way out is **two types, not
one**: a verbose internal IR with an ergonomic layer on top. Forcing a single type
to serve as both a clean public contract *and* a high-fidelity IR ruins one of the
two use cases — usually translation, via fields that disappear without warning.

## Scope

**Three dialects**, each in both directions — this is what enables every
translation combination:

| Dialect | Status in v0.1 |
|---|---|
| `openai` | outbound done, inbound missing |
| `gemini` | outbound done, inbound missing |
| **`anthropic`** | **did not exist — new in the rewrite** |

Anthropic is first-class support, not a later addition: it is the third dialect and
its role is to **prove the design admits a new format without touching `core/`**.
An IR validated against only two formats is not validated.

**Endpoints** (transports), over those three dialects:

| Transport | Speaks dialect |
|---|---|
| `openai` | `openai` |
| `azure` | `openai` |
| `openai-compatible` (groq, ollama, openrouter…) | `openai` |
| `gemini` | `gemini` |
| `vertex` | `gemini` |
| `anthropic` | `anthropic` |

Still to decide whether Anthropic via Bedrock and via Vertex land in v1: those are
new transports over the `anthropic` dialect, not new dialects.

## Order of work

1. **Extended IR** (full params, tool calling, streaming events) — the
   irreversible decision.
2. Split the dialect/transport axes and build out `transports/`.
3. Close the dialects in both directions (`decodeRequest` + `encodeResponse`),
   which is what unblocks Axium.

## Mocking and tests

Tests run against **[llm-mock](https://github.com/axium-lab/llm-mock)**, the
team's own mock server, already deployed and reachable without credentials:

```
https://api.llm-mock.dev/openai/v1
```

It drops straight in as a transport's `baseUrl`, so the suite runs with no keys
and no cost:

```ts
new OpenAICompatibleTransport({ baseUrl: 'https://api.llm-mock.dev/openai/v1' })
```

The `/openai/` prefix suggests one endpoint per dialect; **confirm the `anthropic`
and `gemini` routes** before writing the suite, since testing all three dialects
against the same service depends on it.

Three levels, as in v0.1:

- **unit** — dialects against fixtures on disk. No network. This is where the bulk
  of the tests live, because dialects are pure functions.
- **mock** — against llm-mock over real HTTP. Validates transports and assembly.
- **integration** — against real providers, self-skipping when credentials are
  absent.

## Why `old_code/` is not deleted

It holds tacit knowledge already paid for against real APIs, plus 8 ADRs under
[`old_code/docs/adr/`](./old_code/docs/adr):

- Azure lists deployments with `api-version=2023-03-15-preview` **hardcoded**:
  newer versions return 404 on that endpoint even when valid for inference
  (ADR-0004).
- Gemini Files has a fixed 48 h retention; `purpose` and `expires_after` are
  ignored.
- Vertex AI has no Files API — it goes through Google Cloud Storage with
  `bucketUri`.
- A mapping of 11 error categories with `httpStatus` fallbacks (502 connection,
  504 timeout, 500 otherwise) so it can be forwarded straight to a client
  (ADR-0006).
- A test suite against [llm-mock](https://github.com/axium-lab/llm-mock) that runs
  with no credentials and no cost.

Consult it without leaving the branch:

```bash
git show main:src/internal/providers/azure/azure.models.ts
```
