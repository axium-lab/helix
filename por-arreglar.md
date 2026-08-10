# por arreglar

Known defects, with a reproduction each. One section per defect; delete a section
when its fix lands and its `it.fails` test goes green.

---

**No open defects.**

## Recently closed

### Gemini tool round trips dropped `thoughtSignature` — fixed 2026-08-10

Every multi-turn tool exchange failed on the second turn with
`400 Function call is missing a thought_signature in functionCall parts`. Fixed on
**both** Gemini surfaces; the tier that proves it:

```bash
npm run test:manual -- tools          # ✓ gemini — tools > completes the round trip
npm run test:manual -- interactions   # ✓ gemini — interactions > completes a tool round trip
```

The measurements are kept here because they are the kind of thing that is
expensive to re-derive and easy to guess wrong. Against `gemini-3.6-flash`:

| Turn 2 replays | `generateContent` |
|---|---|
| `functionCall{name,args}` | **400** |
| + `thoughtSignature`, no `id` | **200** |
| + `id`, no `thoughtSignature` | **400** |
| `id` + `thoughtSignature` | **200** |

**The signature is necessary and sufficient. The `id` is irrelevant** — Gemini
answers 200 with a foreign id, with one of our synthesised ids, and with none at
all, because it correlates a result by function name (**asymmetry 1**, which
therefore still holds and is why the encoder still sends no id).

The two surfaces need the same thing in different places, which is why there are
two IR fields rather than one:

| | Where the signature lives | IR field |
|---|---|---|
| `gemini.generate` | **sibling key of `functionCall`** inside one part | `InputToolCall.signature` / `OutputToolCall.signature` |
| `gemini.interactions` | a **`thought` step of its own**, preceding the call | `InputReasoning.signature` |

On Interactions the ordering is also load-bearing: the thought has to precede the
call it explains. `FunctionCallStep` has no signature field there, so the two
mechanisms must not be crossed — there is a comment in
`request.interactions.ts` guarding that.
