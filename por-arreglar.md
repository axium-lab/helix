# por arreglar

Known defects, with a reproduction each. One section per defect; delete a section
when its fix lands and its `it.fails` test goes green.

---

### 🔴 A GCP service account key is committed in the Axium repo — rotate it

**Not a code defect, and not fixable from this repo.** Listed here because it was
found while wiring Gemini Enterprise, and because a leaked key does not stop being
leaked by being noticed.

The service account **`axium-test-vertex@internal-infra-469320.iam.gserviceaccount.com`**
— the one the integration tier authenticates with — has its **private key in two
places**:

| Where | State | Severity |
|---|---|---|
| `axium/api/documentation/postman.v2.json` | **committed and pushed** to Azure DevOps, base64 inside a Postman request body | 🔴 in git history |
| `helix/.env` | plaintext on disk, in the `VERTEX` notes block | 🟠 untracked, local only |
| `helix/.env.test.local` | plaintext on disk, written on 2026-08-15 for the integration tier | 🟠 git-ignored by design |

Verified with `git ls-files --error-unmatch documentation/postman.v2.json`, which
matches, and `git log` on that path, which reaches commit `0bc57b4`.

**Rewriting history is not enough on its own** — anyone who cloned or forked has
it, and Azure DevOps keeps it reachable through the PR that introduced it. Order
of operations:

1. **Rotate first.** Disable the key in IAM and issue a new one. Everything below
   is cleanup; this is the only step that actually revokes access.
2. Scrub `postman.v2.json` (the whole request body, not just the key) and decide
   whether the history rewrite is worth it for a test-only project.
3. Move the new key into `.env.test.local` only, and keep `.env` for notes with no
   secrets in them.

The key grants Gemini Enterprise inference on `internal-infra-469320` plus
read/write on the `axium-test` Cloud Storage bucket — both billable.

Axium's own `roto.md` is arguably the better home for this; it is duplicated
neither there nor tracked anywhere else yet.

---

### Non-text `response_format` is dropped in silence on Interactions

`ResponseFormat` is a `oneOf` over `text`, `audio`, `image` and `video`, and may be
an array of them for multimodal output. `decodeResponseFormat` in
`src/dialects/gemini/request.interactions.ts` maps the `text` arm and returns
`undefined` for everything else, with no warning:

```ts
decodeInteractionsBody({
  model: 'm', input: 'x',
  response_format: { type: 'image', aspect_ratio: '16:9' },
}).request.text            // undefined
```

`response_format` is in `KNOWN_FIELDS`, so it does not reach `passthrough` either
— unlike `image_config` and the rest of known gap 5 in
`src/dialects/gemini/index.ts`, which are unmapped top-level fields and therefore
ride along by default. The array case loses the trailing entries the same way.

The IR has no arm for non-text output, so mapping it means widening the IR. The
cheaper half is making the loss visible, and **that is blocked by the defect
below**: no `decode*` function in the package has a warning channel.

### `passthrough` is forwarded without checking which dialect it came from

`src/core/request.ts` documents the contract as:

> `encodeRequest` decides whether to forward them — which is safe when the target
> is the same dialect, and a judgement call governed by `EncodeOptions` when it is
> not.

Neither encoder does that. Both copy every key onto the target body with no test
beyond a name collision:

```ts
// src/dialects/openai/request.responses.ts, and the same in
// src/dialects/gemini/request.interactions.ts
for (const [key, value] of Object.entries(request.passthrough)) {
  if (key in body) continue;
  body[key] = value;              // ← no look at op.source.dialect
}
```

So a Gemini-only key crosses to OpenAI verbatim. Worst case is a key both
dialects use with different meanings — `response_format` is exactly that — where
the outcome is not a dropped parameter but a request that says something else.

`encodeRequest(op: DecodedRequest, opts)` already receives `op.source.dialect`, so
the gate is local to the two loops. The other half — reporting what was skipped —
is what would let the defect above be reported rather than swallowed, since the
encoder does have a warning channel.

### `HelixResponseStatus` has no `cancelled`, and swallows `queued`

The IR union is `'completed' | 'incomplete' | 'in_progress' | 'failed'`, against
the eight states Google's `Interaction.status` declares. `toStatus` in
`src/dialects/gemini/response.interactions.ts` handles four of them and sends the
rest to `default: 'completed'`:

| Google | IR today | should be |
| --- | --- | --- |
| `cancelled` | `failed` | `cancelled` — no other state represents it |
| `queued` | **`completed`** | `in_progress`, as the OpenAI dialect already does |
| `budget_exceeded` | **`completed`** | `incomplete` |

`queued` is the worse one: it is the state of a `background: true` interaction, so
a client polling through a proxy is told its work finished before it started.
`cancelled` is the more visible one — `POST /v1beta/interactions/{id}/cancel`
answers 200 with `status: "failed"`, and that field is the operation's only
observable result.

Adding `cancelled` changes a public type, so it is a minor version, and the
exhaustive `switch`es that consume it need a pass: `fromStatus` in each dialect,
`toFinishReason`, and `buildStatus` in `src/core/events-to-response.ts`.

## Recently closed

### `gemini.interactions` asked for structured output with a `type` that does not exist — fixed 2026-08-14

Every structured-output request on the Interactions surface came back **400**, so
the surface was unusable for it. Reported from Axium; the encoder emitted a `json`
discriminator, which Google's `ResponseFormat` has no arm for, and dropped the
`mime_type` that is what actually selects JSON.

Measured against `gemini-3.6-flash`, live:

| `response_format` sent | |
|---|---|
| `{type:'json', schema}` | **400** — *"The value 'json' is not supported for 'type'"* |
| `{type:'text', mime_type:'application/json', schema}` | **200**, output conforms to the schema |

Three things kept it hidden, all now closed:

- Helix reported **no warning**, so the loss was invisible until the provider
  answered. The silence was ours, not Google's.
- `api.llm-mock.dev` **ignores `response_format` entirely** — same 200, same echo,
  for the broken shape and the valid one. No mock-tier test can catch this class
  of bug; the assertion has to be on the `wire.body` the encoder produces.
- `tests/manual/structured-output.test.ts` covered `gemini.generate` and OpenAI
  but not this surface. It now covers all three.

Note for anyone tempted by a schema-validation test: `ResponseFormat`'s `oneOf`
carries an open fifth arm (`{"type":"object","additionalProperties":true}`), so a
strict validator **passes** the broken shape (one branch) and **fails** the valid
one (two branches). Assert on the shapes, not on the schema.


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
