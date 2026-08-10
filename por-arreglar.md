# por arreglar

Known defects, with a reproduction each. One section per defect; delete a section
when its fix lands and its `it.fails` test goes green.

---

## 1. Gemini tool round trips fail: `thoughtSignature` is dropped

**Status:** confirmed against the live API on 2026-08-10, with `gemini-3.6-flash`.
**Impact:** *every* multi-turn tool exchange against a current Gemini model fails
on the second turn. Single-turn tool calls are fine — the model asks for the tool
and Helix decodes that correctly. It is replaying the call that breaks.
**Scope:** the `gemini` dialect only. OpenAI completes the same round trip.

### Symptom

The second `helix.responses.create` — the one that carries the tool result back —
throws instead of answering:

```
HelixError: Function call is missing a thought_signature in functionCall parts.
This is required for tools to work correctly, and missing thought_signature may
lead to degraded model performance. Additional data, function call
`default_api:get_weather`, position 2.
```

HTTP 400 from Google.

### Reproduce

The tier already covers it. This test is `it.fails`, so **it passes while the bug
exists** and turns red the day the fix lands:

```bash
npm run test:manual -- tools
# ✓ gemini — tools > completes the round trip — blocked: thoughtSignature is dropped
```

Turn that `it.fails` into `it` in `tests/manual/tools.test.ts` to watch it fail
for real.

### Reproduce without Helix, and see the fix work

Three calls to the raw API prove both halves — that the signature is the cause,
and that returning it is the cure. Needs `HELIX_GEMINI_API_KEY`:

1. **Turn 1** — ask a question with a `functionDeclarations` tool. The reply part
   comes back with **two** keys:

   ```json
   { "functionCall": { "name": "get_weather", "args": { "city": "Valencia" }, "id": "ayF6ZIzb" },
     "thoughtSignature": "…" }
   ```

2. **Turn 2, replaying `functionCall` alone** — what Helix emits today:

   ```json
   { "role": "model", "parts": [{ "functionCall": { … } }] }
   ```
   → **HTTP 400**, the message above.

3. **Turn 2, replaying the part intact** — `thoughtSignature` alongside:

   ```json
   { "role": "model", "parts": [{ "functionCall": { … }, "thoughtSignature": "…" }] }
   ```
   → **HTTP 200**, `"The current weather in Valencia, Spain is **sunny** …"`.

Same request otherwise. The signature is the only variable.

### Diagnosis

Three links, and the one that throws is not the one that loses the data.

**a. `decodeResponse` drops it** — `src/dialects/gemini/response.ts:113`
(`decodeParts`).

The branch reads `call.name`, `call.id` and `call.args` off `part.functionCall`
and then `continue`s. It never looks at the part's *other* keys — and
`thoughtSignature` is a **sibling** of `functionCall`, not a field inside it.

Twenty lines below, at `response.ts:134`, the same key *is* read — but only for
reasoning parts, into `OutputReasoning.signature`.

**b. The IR has nowhere to put it** — `src/core/response.ts`.

```ts
OutputToolCall  = { type, id, name, arguments, raw_arguments? }   // no signature
OutputReasoning = { type, text?, signature? }                     // has one
```

This is the root cause. `OutputReasoning.signature` is already documented as an
"opaque token some providers require to be echoed back on the next turn" — the
exact description of this case. It was only ever wired up for reasoning.

**c. `encodeRequest` omits it** — `src/dialects/gemini/request.ts:429`.

Emits `{ functionCall: { name, args } }`, which is where the 400 comes from.

### Fix

Recommended: **add `signature?: string` to `InputToolCall` and `OutputToolCall`**,
mirroring `OutputReasoning.signature`. Additive and optional, so no consumer
breaks and no other dialect has to change.

Then:

- `gemini/response.ts` — read `part.thoughtSignature` in the `functionCall` branch
  and carry it into the IR.
- `gemini/request.ts` — emit it at **part level**, beside `functionCall`, not
  inside it.
- `gemini/wire.types.ts` — declare `thoughtSignature` on the part type; today it
  is only reachable through an untyped index access.
- No warning when encoding to OpenAI. The field is something Helix itself
  produced, not something the caller asked for, so a warning would be noise in the
  channel that carries real fidelity losses.

### Also broken in the same place

`encodeRequest` **does not replay the tool call's `id`** either, though the IR
carries it. The code predates Gemini sending ids; current models do send them
(`ayF6ZIzb` above) and `decodeResponse` already keeps them — only the encoder
throws them away. Worth fixing in the same pass.

### Workaround until then

The signature survives in `res.metadata.raw`, so a caller can dig it out of the
raw candidate parts and put the whole part back through `passthrough`. Ugly, but
it unblocks a tool loop without waiting for the IR change.

### Scope narrowed: `gemini.generate` only — updated 2026-08-10

This defect is **specific to the `generateContent` surface**. The Interactions
surface (`gemini.interactions`) completes the same round trip; verified live with
`gemini-3.6-flash`:

```bash
npm run test:manual -- interactions
# ✓ gemini — interactions > completes a tool round trip
```

**The requirement did not go away, it became expressible.** Interactions rejects a
replayed call with no reasoning just as firmly — measured on the same day, same
model:

| Turn 2 input | Result |
|---|---|
| `function_call` + `function_result` | **400** `Request contains an invalid argument.` |
| `thought` + `function_call` + `function_result` | **200** |

What changed is *where the signature lives*. On `generateContent` it is a
**sibling key of `functionCall`** inside one part, which is why nothing in the IR
could hold it. On Interactions it is a field of a **`thought` step of its own**,
which maps cleanly onto a content part — so the fix was to give the IR the input
half it was missing:

```ts
// src/core/request.ts — new
InputReasoning = { type: 'reasoning', text?, signature? }   // mirrors OutputReasoning
```

`gemini.interactions` decodes a `thought` step into that part and re-emits it
**ahead of the call it explains**, which is the ordering the API validates. Both
paths are pinned by tests, including one that asserts the 400 still happens when
the reasoning is dropped — so if Google ever relaxes the rule, we find out.

**What this means for the fix above.** The recommendation stands and is still
needed: `InputReasoning` does **not** solve `generateContent`, because there the
signature belongs to the tool-call part rather than to a reasoning block, so
`signature?: string` on `InputToolCall`/`OutputToolCall` is still the right shape
for that surface. The two are complementary, not alternatives.

Callers who need working multi-turn tools today have a supported route:

```ts
new Helix({
  transport: new GeminiTransport({ apiKey }),
  encodeOptions: { surface: 'gemini.interactions' },
});
```

and must replay **the whole assistant turn**, not just the call. Note this is not a
straight copy: `tool_call` and `reasoning` are the same shape on both sides, but
text is `output_text` on the way out and `input_text` on the way in.

```ts
const parts = first.output
  .flatMap((item) => item.content)
  .map((p) =>
    p.type === 'output_text' ? { type: 'input_text', text: p.text } : p,
  )
  .filter((p) => p.type !== 'refusal');   // no input form

input: [...ask.input, { role: 'assistant', content: parts }, toolResultMessage]
```

`tests/manual/interactions.test.ts` has this as a `replayTurn` helper. If callers
keep needing to write it, it belongs in the SDK.

### Not verified

- Whether Gemini 2.x models need the signature. They are retired for recent
  projects, so this could not be tested — the requirement appears to arrive with
  the thinking models.
- Whether a *parallel* tool call (several `functionCall` parts in one reply)
  needs one signature per part. Assume yes until checked.
