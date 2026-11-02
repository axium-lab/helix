# Fixtures

Wire payloads used by the unit suite. Dialects are pure functions, so these files
are the entire input surface: no network, no credentials, no mocking.

Same filenames across every dialect folder, on purpose — that is what makes the
cross-dialect test table-driven (`from × to × case`).

## Provenance

| File | Source |
|---|---|
| `simple.request.json` | hand-written (it is our input) |
| `simple.response.json` | **captured** from llm-mock |
| `models-list.response.json` | **captured** from llm-mock |
| `auth-error.response.json` | **captured** from llm-mock (401 with `sk-mock-invalid`) |
| `tool-roundtrip.*` | hand-written to spec — llm-mock does not emit tool calls |
| `truncated.response.json` | hand-written to spec — llm-mock ignores `max_tokens` |
| `refusal.response.json` | hand-written to spec |
| `rate-limit.error.json` | hand-written to spec |
| `interactions-simple.request.json` | hand-written (it is our input) |
| `interactions-simple.response.json` | **captured** from llm-mock |
| `interactions-stream.sse.txt` | **captured** from llm-mock |
| `interactions-tool-roundtrip.*` | hand-written to spec — llm-mock ignores `tools` |
| `gemini-enterprise-models-list.response.json` | **captured** from llm-mock (`/gemini-enterprise`) |
| `gemini-enterprise-model-get.response.json` | **captured** from llm-mock (`/gemini-enterprise`) |
| `anthropic/simple.response.json` | **captured** from llm-mock (`/anthropic/v1`) |
| `anthropic/models-list.response.json` | **captured** from llm-mock |
| `anthropic/auth-error.response.json` | **captured** from llm-mock (401 with `sk-mock-invalid`) |
| `anthropic/stream.sse.txt` | **captured** from llm-mock |
| `anthropic/tool-roundtrip.*`, `truncated`, `refusal`, `rate-limit`, `thinking` | hand-written to spec — llm-mock ignores `tools` and `max_tokens`, and has no thinking or refusal |

The `gemini-enterprise-` prefix marks payloads from the **other endpoint** serving this same
dialect, not another surface. Generation and streaming need no such files: Gemini Enterprise
answers those byte-identically to AI Studio, which is the whole reason it is a
transport and not a dialect. Only the model collection differs — a
`publisherModels` envelope with `publishers/google/models/…` names — so only that
one is captured. See the header of `src/dialects/gemini/models.ts`.

The `interactions-` prefix marks the second Gemini surface, the same way
`responses-` marks OpenAI's — two wire formats per dialect, so the filename has to
say which one. They are **not** part of the `from × to × case` matrix, because
`interactions-*` has no OpenAI counterpart; the cross-surface cases live in
`tests/unit/cross-dialect.test.ts` under "reaching the Interactions surface".

llm-mock `0.7.0` is an echo server with real auth validation. It faithfully
reproduces each dialect's success shape and each dialect's native auth-error
shape, but it ignores `tools`, ignores `max_tokens`, accepts any model id, and
exposes no scenario triggers (tried: `x-mock-status`, `x-mock-scenario`,
`x-llm-mock-status` headers and in-prompt markers).

It **does** serve the Interactions surface, including the lifecycle verbs — at
`/gemini/v1beta/interactions`, under the same `/gemini` prefix `MOCK.geminiBaseUrl`
already uses. Verified 2026-08-10, which is why `tests/mock/interactions.test.ts`
exists rather than the surface resting on unit fixtures alone. Its `GET` is
stateless: it synthesises a deterministic reply instead of returning what was
stored, so it proves the route and the shape, not the persistence.

**The hand-written files are unverified against a real provider.** Confirm them
against OpenAI and Gemini before treating a failing cross-dialect test as a bug in
our code.

## The eight asymmetries these fixtures encode

This is the actual requirements list for the IR. Every line is a place where a
naive design breaks.

1. **Tool results have no id on Gemini.** OpenAI replies with a `tool` role message
   carrying `tool_call_id`; Gemini uses a `user` role part with `functionResponse`
   and correlates **by function name only**. Round-tripping OpenAI → Gemini →
   OpenAI must therefore preserve the id somewhere, or it is lost.
2. **Arguments are a JSON string on OpenAI, an object on Gemini.**
   `"arguments": "{\"city\":\"Paris\"}"` vs `"args": { "city": "Paris" }`. Parsing
   and re-serialising is lossy on key order and on numeric formatting.
3. **Tool calls do not change `finishReason` on Gemini.** OpenAI sets
   `finish_reason: "tool_calls"`; Gemini keeps `finishReason: "STOP"`. Tool use has
   to be detected by inspecting the parts, never by reading the finish reason.
4. **Refusal is a field on OpenAI, a finish reason on Gemini.** OpenAI returns a
   textual `message.refusal` with `finish_reason: "stop"`; Gemini returns
   `finishReason: "SAFETY"`, **no content at all**, and `safetyRatings`. An IR that
   assumes refusals carry text cannot represent Gemini's.
5. **The assistant role is named differently.** `assistant` vs `model`.
6. **System prompts live in different places.** A `system` role message inside
   `messages` vs a `systemInstruction` object beside `contents`.
7. **The model travels in a different layer.** `body.model` vs the URI path
   (`/v1beta/models/{model}:generateContent`). This is why `encodeRequest` must
   return a whole `WireRequest`, not just a body.
8. **Usage fields differ in name and in shape.** `prompt_tokens` /
   `completion_tokens` / `total_tokens` vs `promptTokenCount` /
   `candidatesTokenCount` / `totalTokenCount` — and a third vocabulary on
   Interactions, `total_input_tokens` / `total_output_tokens` / `total_tokens`.
   Plus the per-modality breakdown arrays, which the IR does not model. The four
   translations live in `src/dialects/*/usage.ts` and are exported, because a
   proxy that forwards a stream verbatim needs the vocabulary without the IR round
   trip; `tests/unit/dialects/usage.test.ts` is the table that keeps them agreeing.
   Note `total_tool_use_tokens` / `toolUsePromptTokenCount`: Google counts it as
   input, and on `generateContent` it is an addend of the total rather than a slice
   of the prompt count.

Anthropic adds a few of its own, each resolved in `src/dialects/anthropic/` and
covered by `tests/unit/dialects/anthropic/`: `max_tokens` is required; `input_tokens`
excludes cached tokens; tool arguments are an object (like Gemini) but results
correlate by id (like OpenAI); thinking blocks carry a `signature` that must be
replayed; a refusal is a stop reason with `stop_details` and no content; and the
`tool_choice` object also carries `disable_parallel_tool_use`.

Also worth noting: truncation is `"length"` on OpenAI and `"MAX_TOKENS"` on Gemini,
and Gemini's refusal fixture has a candidate with **no `content` key whatsoever** —
which is what `noUncheckedIndexedAccess` is in the tsconfig to catch.

## Regenerating the captured files

```bash
K=sk-mock-key-01
curl -s https://api.llm-mock.dev/openai/v1/chat/completions \
  -H "Authorization: Bearer $K" -H 'Content-Type: application/json' \
  -d @tests/fixtures/openai/simple.request.json | python3 -m json.tool --indent 2
```

Endpoints and auth per dialect are documented in [`.env.test`](../../.env.test).
