# Helix — public surface

> The package's API design for the rewrite (branch `refactor`).
> A working document: what is settled is written in the present tense; what is not
> lives under [Open decisions](#open-decisions).

Helix is an npm package with no server and no process of its own. It covers two use
cases from one engine: **dialect translation** (consumed by **Axium**, which is
what exposes HTTP) and a **provider-agnostic SDK** (consumed by application code).

## Convention

**Classes where there is state or configuration; plain objects where things are pure functions.**

```ts
new Helix({ transport })                    // carries config → class
new AzureTransport({ apiKey, baseUrl })     // carries credentials → class
dialects.openai.decodeRequest(wire)         // pure function → plain object
```

Dialects have nothing to instantiate: they hold no credentials, touch no network
and are deterministic.

---

## 1. `Helix` — the SDK

```ts
import { Helix } from '@axium-lab/helix';

const helix = new Helix({ transport });
```

```ts
class Helix {
  constructor(config: HelixConfig);

  readonly responses: Responses;
  readonly files: Files;
  readonly models: Models;
  readonly test: Test;

  readonly transport: Transport;
  readonly capabilities: Capabilities;

  /** @internal — every resource goes through here; the single HelixError mapping point */
  protected request<T>(op: DecodedRequest): Promise<T>;
}
```

Having error mapping live in one inherited method replaces v0.1's
`wrapError(adapter.files, mapError)`, which forced you to wrap each resource by
hand and to remember doing it for every new resource.

`Helix` is extensible by design: `class AxiumHelix extends Helix` allows adding
telemetry, caching or rate limiting in the parent project without Helix knowing.

### Resources

```ts
class Responses {
  create(params: HelixRequest): Promise<HelixResponse>;
  stream(params: HelixRequest): AsyncIterable<HelixEvent>;
}

class Files {
  create(params: FilesCreateParams): Promise<FileObject>;
  get(id: string): Promise<FileObject>;
  list(): Promise<FileObject[]>;
  delete(id: string): Promise<{ id: string; deleted: true }>;
}

class Models {
  list(): Promise<ModelInfo[]>;
  get(id: string): Promise<ModelInfo>;
}

class Test {
  connection(): Promise<boolean>;   // never throws
}
```

### Usage

```ts
const res = await helix.responses.create({ model, input });

for await (const ev of helix.responses.stream({ model, input })) { /* … */ }

const f = await helix.files.create({ file });
await helix.files.delete(f.id);

const models = await helix.models.list();
```

`helix.capabilities` is **synchronous** and spends no network: it makes it possible
to answer "this provider does not support files" without burning a call.

---

## 2. Transports — auth, URL and endpoint quirks

A transport is **(wire dialect) + (transport/auth) + (endpoint)**. It is what
dissolves v0.1's conflated axes: `azure` is not a dialect, it is an endpoint that
speaks the OpenAI dialect with its own auth.

```ts
interface Transport {
  readonly dialect: DialectName;         // which wire this endpoint speaks
  readonly capabilities: Capabilities;

  prepare(req: WireRequest): Promise<WireRequest>;   // baseUrl + auth + api-version
  send(req: WireRequest): Promise<WireResponse>;
  sendStream(req: WireRequest): AsyncIterable<Uint8Array>;
}
```

```ts
new OpenAITransport({ apiKey, baseUrl? })
new AzureTransport({ apiKey, baseUrl, apiVersion })
new GeminiTransport({ apiKey })
new VertexTransport({ projectId, location, credentials, bucketUri? })
new AnthropicTransport({ apiKey, version? })
new OpenAICompatibleTransport({ apiKey, baseUrl })   // groq, ollama, openrouter…
```

Equivalent sugar, if the shorter form reads better at the call site:

```ts
transports.openai({ apiKey })
transports.azure({ apiKey, baseUrl, apiVersion })
transports.vertex({ projectId, location, credentials })
```

Cases this axis resolves with no new code: `VertexTransport` serves
`capabilities.files` through Google Cloud Storage; `AzureTransport` injects
`api-version`; any OpenAI-compatible vendor comes in through
`OpenAICompatibleTransport`.

---

## 3. Dialects — pure translation, no network

```ts
import { dialects } from '@axium-lab/helix';

dialects.openai
dialects.anthropic
dialects.gemini
```

All three are at **full parity**: the same methods in both directions, with no
second-class dialect. `anthropic` is new in the rewrite (it did not exist in v0.1)
and its additional role is to serve as proof that the design admits a new format
without touching `core/`.

```ts
interface Dialect {
  readonly name: DialectName;

  decodeRequest(req: WireRequest): DecodedRequest;
  encodeRequest(op: DecodedRequest, opts?: EncodeOptions): EncodedRequest;
  decodeResponse(res: WireResponse, op: DecodedRequest): HelixResponse;
  encodeResponse(res: HelixResponse, op: DecodedRequest): WireResponse;

  decodeStream(chunks: AsyncIterable<Uint8Array>): AsyncIterable<HelixEvent>;
  encodeStream(events: AsyncIterable<HelixEvent>): AsyncIterable<Uint8Array>;

  encodeError(err: HelixError): WireResponse;
}
```

Pure functions, testable against fixtures and with no credentials.

`encodeRequest` returns a **complete** `WireRequest`, not just the body: that is
what lets Gemini put the model in the URI (`/v1beta/models/x:generateContent`) and
OpenAI put it in the body, each dialect deciding its own HTTP shape.

`decodeResponse` and `encodeResponse` receive the `DecodedRequest` because
interpreting a response usually requires context from the request: the model asked
for, whether it was streaming, the schema requested.

`encodeError` exists because a proxy that translates correct responses but returns
errors in a foreign format breaks client SDKs, which `catch` on concrete shapes.

### Wire

```ts
interface WireRequest {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;                          // '/v1/chat/completions'
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
}

interface WireResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}
```

`headers` are part of the contract, not an extra: `anthropic-version` changes the
expected shape, auth lives there (`x-api-key` / `Authorization` / `api-key`), and
`Accept: text/event-stream` may be the only signal that streaming was requested.

### `DecodedRequest`

The `path` is the only thing revealing which operation was requested, so the result
declares it and the consumer can `switch` without guessing:

```ts
type DecodedRequest =
  | { operation: 'responses.create'; stream: boolean; request: HelixRequest }
  | { operation: 'models.list' }
  | { operation: 'models.get'; model: string }
  | { operation: 'files.create'; file: HelixFileUpload }
  | { operation: 'files.get' | 'files.delete'; fileId: string }
  | { operation: 'files.list' };
```

### Fidelity loss, made explicit

Cross-dialect translation is not lossless: OpenAI's `logprobs` does not exist on
Gemini. The policy is part of the interface, not implicit behaviour.

```ts
interface EncodeOptions {
  onUnsupported?: 'ignore' | 'warn' | 'throw';   // default: 'warn'
}

interface EncodedRequest {
  wire: WireRequest;
  warnings: HelixWarning[];    // [{ code: 'unsupported_param', param: 'logprobs' }]
}
```

Axium can propagate those warnings in a header and so find out what is being lost
in production, instead of discovering it through a support ticket.

### Shortcut

```ts
await translate({ from: dialects.openai, to: transport, request: wireIn });
```

---

## 4. Core — contract and helpers

```ts
import { HelixError, isHelixError, HelixObject } from '@axium-lab/helix';
```

```ts
class HelixError extends Error {
  category: HelixErrorCategory;
  provider: string;
  httpStatus: number;                    // always a number
  requestId?: string;
  meta?: Record<string, unknown>;        // raw provider body
  cause?: unknown;
}

isHelixError(err): err is HelixError

HelixObject.Response | HelixObject.File | HelixObject.Model
```

Categories: `auth_error`, `permission_denied`, `not_found`, `rate_limit`,
`quota_exceeded`, `content_filter`, `invalid_request`, `server_error`, `timeout`,
`connection_error`, `unknown`.

`httpStatus` is never `undefined`: when the provider gave no HTTP response it falls
back to `502` for `connection_error`, `504` for `timeout` and `500` otherwise, so it
stays forwardable as-is.

---

## 5. IR — the intermediate model

The IR is a **superset of the wire**, not an ergonomic simplification. Ergonomics
live in the `Helix` class; the IR prioritises fidelity.

```ts
interface HelixRequest {
  model: string;
  input: InputMessage[];
  instructions?: string;
  tools?: HelixTool[];
  tool_choice?: HelixToolChoice;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  max_output_tokens?: number;
  stop?: string[];
  seed?: number;
  n?: number;
  text?: { format?: HelixResponseFormat };
  reasoning?: { effort?: 'low' | 'medium' | 'high'; max_tokens?: number };

  passthrough?: Record<string, unknown>;   // whatever the dialect did not recognise
}
```

`passthrough` is what prevents silent loss: whatever `decodeRequest` cannot map is
not discarded but kept, and `encodeRequest` decides whether to forward it.

`metadata` on responses is `{ provider: string; raw: unknown }` — never a closed
`Record<ProviderKind, …>`, which forced the public type to know the list of
providers.

---

## 6. Exported types

```ts
// entry and configuration
Helix, HelixConfig, Capabilities
Dialect, DialectName, Transport

// wire
WireRequest, WireResponse
DecodedRequest, EncodedRequest, EncodeOptions, HelixWarning

// request IR
HelixRequest, InputMessage, InputContentPart, InputText, InputFile
HelixTool, HelixToolChoice, HelixResponseFormat, HelixRole

// response IR
HelixResponse, OutputItem, OutputMessage, OutputToolCall
OutputContentPart, OutputTextPart, RefusalPart
HelixEvent, HelixUsage, HelixResponseStatus, HelixFinishReason

// resources
FileObject, FilesCreateParams, HelixFileUpload
HelixFilePurpose, HelixFileStatus, ModelInfo

// errors
HelixError, HelixErrorCategory
```

The `Dialect` and `Transport` types are public on purpose: they allow adding a
dialect or an endpoint from outside without modifying the package.

---

## 7. How Axium consumes it

The whole proxy, with the symmetry on display:

```ts
const decoded  = dialects.openai.decodeRequest(wireIn);        // client speaks OpenAI
const { wire } = dialects.gemini.encodeRequest(decoded);       // provider speaks Gemini
const wireOut  = await transport.send(await transport.prepare(wire));
const ir       = dialects.gemini.decodeResponse(wireOut, decoded);
const wireBack = dialects.openai.encodeResponse(ir, decoded);  // back to OpenAI
```

On failure, the last line is replaced by `dialects.openai.encodeError(err)`, so the
client receives the shape its SDK expects.

Helix emits a stream of IR events; turning them into SSE over the HTTP response is
Axium's responsibility.

---

## Out of scope for v1

Not included until there is a concrete need: `embeddings`, `batches`, `images`,
`audio`, `fine-tuning`, `helix.responses.get(id)`.

---

## Testing

Tests use **[llm-mock](https://github.com/axium-lab/llm-mock)**, the team's own
mock server, deployed and reachable with no credentials:

```ts
new OpenAICompatibleTransport({ baseUrl: 'https://api.llm-mock.dev/openai/v1' })
```

That it drops in as any other `baseUrl` is no accident: it is the payoff of
transport being a separate axis — a mock endpoint is just another endpoint, and
neither the dialect nor the `Helix` class needs mocking.

Three levels:

| Level | Against what | Network | What it validates |
|---|---|---|---|
| unit | fixtures on disk | no | dialects (pure functions) — the bulk of the suite |
| mock | llm-mock over HTTP | yes | transports and assembly |
| integration | real providers | yes | self-skips without credentials |

**Pending:** confirm llm-mock's routes for the `anthropic` and `gemini` dialects.
The `/openai/` prefix suggests one endpoint per dialect; testing all three against
the same service depends on it.

## Open decisions

1. **`createHelix` as an alias** of the class, alongside `new Helix`.
   Recommendation: the class only — two ways to do one thing is documentation debt.
2. **Transports: classes, factories or both.** Classes stay coherent with
   `new Helix`; factories read shorter at the call site.
3. **`warnings`: return channel vs callback.** Returning forces
   `{ wire, warnings }` across the API; a callback keeps it clean but is easier to
   ignore silently.
4. **Subpath exports** (`@axium-lab/helix/dialects`) versus everything through the
   root. **Already declared** in `package.json` (`./core`, `./dialects`,
   `./transports`), because adding them later would be breaking — but they are
   trivially removable while nothing is published, and they do pin the `src/`
   layout.
5. **`decodeResponse` receiving `DecodedRequest`** is coupling; without it a Gemini
   response cannot be interpreted without knowing what was asked. The alternative
   is an explicit `context` object.
6. **`detectDialect(wire)`** is only needed if Axium wants a catch-all route
   instead of per-dialect prefixes.
