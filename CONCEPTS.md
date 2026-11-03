# Helix — concepts

> A document for **understanding** the design. For exact signatures and types, see
> [`API.md`](./API.md).

The whole package is four pieces:

> A **translator** (dialect), a **courier** (transport), a **common language**
> (core) and a **receptionist** (`Helix`) that pairs translator with courier so the
> consumer thinks about neither.

Everything else is detail belonging to those four.

---

## 1. CORE — the common language

**What it is:** the vocabulary Helix thinks in internally. It does nothing and has
no methods — these are only data shapes. It is the neutral language every provider
translates into.

It is called the **IR** (*Intermediate Representation*), the compiler term for a
pivot format. Its reason to exist: translating between 5 formats without a pivot
needs 20 translators (each one against every other); with a pivot it needs 10,
because each format only learns how to reach the centre and come back. That is what
turns the problem into **N+M** instead of **N×M**.

### The three main shapes

- **`HelixRequest`** — a normalised request: which model, which messages, which
  temperature, which tools. It no longer matters whether it came from OpenAI or
  Gemini — here they are all alike.
- **`HelixResponse`** — a normalised response: the text, why it stopped, how many
  tokens it spent, and the raw original payload just in case.
- **`HelixEvent`** — one small piece of a response when it arrives streaming. A
  `HelixResponse` is the final result; a `HelixEvent` is a crumb along the way.

### The only part with behaviour

- **`HelixError`** — the error class. Every failure from every provider ends up as
  one of these, with a `category` (`rate_limit`, `auth_error`…) and a `httpStatus`
  that is always a number, so it can be forwarded as-is.
- **`isHelixError(err)`** — tells you whether a caught error is Helix's. Used in
  the `catch`.

### The two rules of the IR

1. **It is the irreversible decision.** Everything else hangs off these types;
   changing them later touches every dialect and every consumer.
2. **It is a superset of the wire, not a simplification.** If the pivot cannot
   express something a format can (`logprobs`, say), that something is lost
   forever on the way through the centre, even when source and destination both
   supported it. Ergonomics get solved in the `Helix` class, not by trimming the
   IR.

---

## 2. DIALECTS — the translators

**What it is:** a dialect knows how to speak **one** wire format — OpenAI's or
Gemini's today — and translate it into the common language, in both directions.

**The rule that defines it:** a dialect **never touches the network**. It knows no
URLs and no API keys. It takes text in and gives text back. It is a pure function,
which is why it gets tested against sample files, in milliseconds, with no
credentials.

There are **three** today: `dialects.openai`, `dialects.gemini` and
`dialects.anthropic`, all complete for text generation. The registry is a full
`Record`, so a missing entry is a compile error rather than an `undefined` at
runtime.

### Its methods

**`decodeRequest(httpRequest)` → recognised operation**

Takes a raw HTTP request (verb, path, body, query) and makes sense of it. Two jobs
at once:

1. It works out **what is being asked** by looking at the path:
   `/v1/chat/completions` means "generate text", `/v1/files` means "upload a
   file", `/v1/models` means "list models".
2. It converts the body into the common language.

Used to **come in**: it is the door through which Axium receives a client request.

**`encodeRequest(operation)` → httpRequest**

The exact inverse. Takes an operation in the common language and builds the HTTP
request that provider understands: verb, path, body and query.

Used to **go out** towards the provider. This is where Gemini decides to put the
model in the URL and OpenAI puts it in the body.

**`decodeResponse(httpResponse, operation)` → decoded response**

Takes what the provider answered and translates it into the common language. It
also needs the original operation, because a response often cannot be interpreted
without knowing what was asked.

The result is labelled with the operation it answers — a model list is not a
`HelixResponse`, and a caller has to be able to tell them apart without inspecting
the payload.

Used to **understand what came back**.

**`encodeResponse(decodedResponse, operation)` → httpResponse**

The inverse. Takes a response in the common language and writes it in that
provider's format.

A proxy hands this exactly what `decodeResponse` produced, unopened: it does not
necessarily know which operation it is relaying. Only the SDK, which always does,
unwraps first.

Used to **hand the client something its SDK recognises**. It is the proxy's last
line.

**`encodeError(error)` → httpResponse**

Same as the previous one but for failures: converts a `HelixError` into the error
format that dialect uses.

It exists so that **the client's `catch` keeps working**. Without it, correct
responses translate fine and failures break.

**`decodeStream(chunks, operation)` → stream of `HelixEvent`**

Takes the chunks arriving over the open connection and converts them into
common-language events, one at a time, as they arrive.

**`encodeStream(events, operation)` → chunks**

The inverse: takes common-language events and writes them in that provider's
streaming format.

Both need the operation for a reason that only shows up in practice: **the
streaming format differs per surface, not just per provider.** OpenAI's two
surfaces stream completely differently — one sends anonymous chunks ending in a
`[DONE]` marker, the other sends ten kinds of named event and no marker at all.

### The symmetry, in one sentence

Four methods, two directions. **`decode*` translates towards the common language,
`encode*` translates away from it.** `*Request` is what goes, `*Response` is what
comes back.

---

## 3. TRANSPORTS — the couriers

**What it is:** a transport knows **where** a provider lives and **how** to
identify itself to it. It carries the envelope; it does not read the letter.

**The rule that defines it:** a transport understands nothing about formats. It has
no idea whether OpenAI or Gemini is inside. It only adds the address and the keys,
and makes the call.

This split fixes v0.1's design mistake: **Azure is not a different format, it is a
different address**. It speaks the same language as OpenAI but lives at another URL
and authenticates differently — and adding it required **no translation code at
all**, which is the clearest evidence the split was right.

Eight exist today: `OpenAITransport`, `AzureTransport`, `GeminiTransport`,
`GeminiEnterpriseTransport`, `OpenAICompatibleTransport` (Groq, Ollama, OpenRouter,
vLLM…), `AnthropicTransport`, `FoundryAnthropicTransport` and
`VertexAnthropicTransport`.

**Gemini Enterprise is the clearest proof of the split, cleaner than Azure.** It answers
`generateContent` byte-identically to Google AI Studio, so the `gemini` dialect
reached it with two lines changed — and those two were about *it naming its model
collection differently*, not about its address. Everything else is
rewriting paths and minting an OAuth token, which is what a courier is for.

### When the body changes, it is a surface, not a transport

Claude on Vertex AI was the case that forced this rule to be written down. It
speaks the Messages wire, but with `model` in the URL, `anthropic_version` as a
body field instead of a header, and streaming chosen by the verb. A transport
could have done that by editing the payload — and it would have been the third
body-reading exception the warning below is about.

It is not a transport concern. The test is simple: **if the JSON changes, it is
the dialect's job**; if only the host, the path or the headers change, it is the
transport's. Azure was a transport because the body was byte-identical. Vertex
is a *surface* of the `anthropic` dialect, `anthropic.vertex`, opt-in through
`EncodeOptions.surface` exactly like `gemini.interactions` — and
`VertexAnthropicTransport` then carries the `/models/{m}:verb` path over to
Google's publisher prefix without reading a byte, the way Gemini Enterprise does.
The same shape would serve Bedrock (`/model/{id}/invoke`, `anthropic_version`
in the body), as a second surface and a SigV4 transport.

### The rule has two documented exceptions

Both are transports that must read a body, which the rule forbids:

- **Azure** needs the deployment name for its URL, and on Azure the deployment is
  chosen per request — it lives in `body.model`, where the dialect put it.
- **Gemini's file upload** is a two-step exchange: start, read a URL from a
  response header, then send the bytes. One logical operation, two HTTP requests,
  and `encodeRequest` returns only one.

Both are annotated in the code. **A third would mean the contract should grow
multi-step operations rather than keep collecting exceptions.**

Gemini Enterprise was the first real test of that warning, and it **passed**: it
needed no body read at all for generation or models, because the `gemini` dialect
already puts the model in the path. Where Azure had to reach into `body.model`,
this one reads nothing.

The one place it does open a body is `files.*`, which Gemini Enterprise does not
serve at all — those are diverted to Cloud Storage, and the transport both takes the
upload apart and *synthesises* the response. That last part is genuinely new, and
it is annotated as such. **If a fourth appears, the contract should grow**: the
shape it wants is an operation that can express several round trips to a possibly
different service, which would absorb Gemini's resumable upload and this at once.

### Its methods

**`prepare(httpRequest)` → httpRequest**

Takes the request the dialect built and completes it with whatever it needs to
travel: the base URL, the auth header, the `api-version` if the provider asks for
one, a refreshed token if that is required.

Used to turn a "generic" request into one addressed to a specific endpoint.

**`send(httpRequest)` → httpResponse**

Makes the call and returns what the server answered. Here, and only here, is there
network.

**`sendStream(httpRequest)` → chunks**

The same, but it leaves the connection open and returns chunks as they arrive.

### Its two properties

- **`dialect`** — states which language this endpoint speaks. `AzureTransport`
  answers `'openai'`. It is the piece that connects the two categories: it tells
  you which translator to pair with this courier.
- **`capabilities`** — states what this endpoint can do (does it support files?
  streaming?). It is data, not a call: it can be read without spending network.

---

## 4. HELIX — the receptionist

**What it is:** the class you use when writing an ordinary application and want to
know nothing about the above. It pairs a translator with a courier and offers
convenient methods.

```ts
const helix = new Helix({ transport });
```

**What it does inside, always the same:** translates the request with
`encodeRequest`, completes it with `prepare`, sends it with `send`, and translates
the response with `decodeResponse`. If anything fails, it converts it into a
`HelixError`. Four steps, hidden.

### `helix.responses` — generating text

- **`create(params)`** — sends the request and waits. Returns the complete
  response. This is the call for 90 % of cases.
- **`stream(params)`** — sends the request and returns the chunks as they arrive,
  to be walked with `for await`.

### `helix.files` — files

- **`create({ file })`** — uploads a file and returns its record with an `id`. That
  `id` is what you later reference in a request so the model can read it.
- **`get(id)`** — reads the record of an already uploaded file (name, size,
  status).
- **`list()`** — lists uploaded files.
- **`delete(id)`** — deletes it.

### `helix.models` — models

- **`list()`** — returns the models available on that provider, normalised.
- **`get(id)`** — returns the details of a specific one.

### `helix.test` — checking

- **`connection()`** — checks whether the credentials and URL work. Returns `true`
  or `false` and **never throws**, so it can be used in a health check.

### Its properties

- **`transport`** — the courier it was given, accessible.
- **`capabilities`** — a shortcut to the transport's capabilities, no network
  spent.

---

## How they fit: the two journeys

**When writing an application (SDK):** only the receptionist is involved.

```
app → Helix → [translator: encodeRequest] → [courier: prepare + send]
                                                      ↓
app ← Helix ← [translator: decodeResponse] ←──────────┘
```

**When Axium acts as a proxy:** there is no receptionist, and the two methods the
SDK never uses come into play.

```
client (OpenAI format)
   → dialects.openai.decodeRequest     ← the only place it is used
       → IR
   → dialects.gemini.encodeRequest
       → courier: prepare + send
   → dialects.gemini.decodeResponse
       → IR
   → dialects.openai.encodeResponse    ← the only place it is used
client receives OpenAI format
```

Gemini's translator never learned that OpenAI exists. That is the whole design.

Streaming is the same journey with a different cargo: `decodeStream` instead of
`decodeResponse`, `encodeStream` instead of `encodeResponse`, and events flowing
instead of one payload.

---

## 5. The accumulator — turning a trickle back into an object

Streaming arrives in pieces, but eventually you want the finished thing. That is
`eventsToResponse`, and the `ResponseAccumulator` behind it.

```
response.start   { id, model }
content.delta    "Hel"
content.delta    "lo, wor"
content.delta    "ld"
response.delta   { finish_reason, usage }
                       ↓
{ output_text: 'Hello, world', finish_reason: 'end_turn', usage: {…} }
```

It exists for three reasons, and the first is not optional: the terminal event
`response.done` carries the assembled `HelixResponse`, so **someone has to assemble
it**. A dialect has to accumulate anyway, to know when a block of content ends. And
if it were not shared, each dialect would grow its own — subtly different, so the
same stream would produce one answer through OpenAI and another through Gemini.

**The part that is not obvious: tool arguments.** Text concatenates trivially. Tool
arguments arrive as fragments of an incomplete JSON string —`{"city"`, `:"Par`,
`is"}`— and none parses on its own. So they are buffered as text and only turned
into an object when the block closes.

```ts
const res = await eventsToResponse(helix.responses.stream(params), 'openai');
```

Which also means **`create` is `stream` drained to its end**: asking and waiting is
streaming where you ignore the intermediate steps.

---

## Summary table

| Piece | Knows about | Knows nothing about | Touches network |
|---|---|---|---|
| **core** | data shapes | everything else | no |
| **dialects** | wire formats | URLs, credentials, other dialects | **no** |
| **transports** | URLs, credentials | wire formats | **yes** |
| **Helix** | pairing the two | — | via transport |

---

## What exists today

| | Built |
|---|---|
| Dialects | `openai` (two surfaces), `gemini` (two surfaces), `anthropic` |
| Transports | OpenAI, Azure, OpenAI-compatible, Gemini, Gemini Enterprise, Anthropic |
| Operations | generation, streaming, models, files, connection check |

Three dialects, six endpoints. That ratio is the whole argument.

The compatibility tables in [`README.md`](./README.md) have the detail.
