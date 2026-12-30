# Helix — public surface

Reference for what the package exports. For the reasoning behind the design see
[`CONCEPTS.md`](./CONCEPTS.md); for what is and is not implemented see the
compatibility tables in [`README.md`](./README.md).

## Convention

**Classes where there is state or configuration; plain objects where things are
pure functions.**

```ts
new Helix({ transport })                    // carries config → class
new AzureTransport({ apiKey, baseUrl })     // carries credentials → class
dialects.openai.decodeRequest(wire)         // pure function → plain object
```

Dialects hold no credentials, touch no network and are deterministic, so there is
nothing to instantiate.

---

## 1. `Helix` — the SDK

```ts
import { Helix, OpenAITransport } from '@axium-lab/helix';

const helix = new Helix({ transport: new OpenAITransport({ apiKey }) });
```

```ts
class Helix {
  constructor(config: HelixConfig);

  readonly responses: Responses;
  readonly files: Files;
  readonly models: Models;
  readonly test: Test;

  readonly transport: Transport;
  readonly dialect: Dialect;
  /** Synchronous; spends no network. */
  get capabilities(): Capabilities;

  /** @internal Single point where anything thrown becomes a HelixError. */
  protected guard<T>(fn: () => Promise<T>): Promise<T>;
}

interface HelixConfig {
  transport: Transport;
  /** Resolved from `transport.dialect` when omitted. */
  dialect?: Dialect;
  /** Policy for parameters the target cannot express. Defaults to warning. */
  encodeOptions?: EncodeOptions;
  /** Called when encoding drops or alters something. */
  onWarning?: (warnings: HelixWarning[]) => void;
}
```

`guard` is `protected` so a subclass can wrap every call:

```ts
class AxiumHelix extends Helix {
  protected override async guard<T>(fn: () => Promise<T>): Promise<T> {
    // telemetry, caching, retries…
    return super.guard(fn);
  }
}
```

### Resources

```ts
class Responses {
  create(params: HelixRequest): Promise<HelixResponse>;
  /** Not async: returns an iterable immediately; the request goes out on iteration. */
  stream(params: HelixRequest): AsyncIterable<HelixEvent>;
}

class Files {
  create(params: FilesCreateParams): Promise<FileObject>;
  get(id: string): Promise<FileObject>;
  list(): Promise<FileObject[]>;
  delete(id: string): Promise<{ id: string; deleted: true }>;
}

class Models {
  /** In the provider's own order, deliberately not sorted. */
  list(): Promise<ModelInfo[]>;
  get(id: string): Promise<ModelInfo>;
}

class Test {
  /** Never throws. Uses the model route: no tokens generated, nothing billed. */
  connection(): Promise<boolean>;
}
```

---

## 2. Transports

A transport is **(wire dialect) + (auth) + (endpoint)**.

```ts
interface Transport {
  readonly dialect: DialectName;
  readonly capabilities: Capabilities;

  /** Adds base URL, auth, any mandated parameter. `send` calls this already. */
  prepare(req: WireRequest): Promise<WireRequest>;
  /** Does NOT throw on an HTTP error status — only when there is no response. */
  send(req: WireRequest): Promise<WireResponse>;
  sendStream(req: WireRequest): AsyncIterable<Uint8Array>;
}
```

```ts
new OpenAITransport({ apiKey, baseUrl?, organization?, project? })
new AzureTransport({ apiKey? | credentials? | accessToken? | getAccessToken?,
                     baseUrl, apiVersion, deployment?, scope?, managedIdentityClientId? })
new GeminiTransport({ apiKey, baseUrl? })
new OpenAICompatibleTransport({ baseUrl, apiKey?, capabilities? })
new GeminiEnterpriseTransport({ projectId, location, baseUrl?, publisher?,
                                apiVersion?, bucketUri?,
                                credentials? | accessToken? | getAccessToken? })
new AnthropicTransport({ apiKey, baseUrl?, apiVersion?, betas?, workspaceId? })
new FoundryOpenAITransport({ apiKey? | credentials? | accessToken? | getAccessToken?,
                             resource? | baseUrl?, scope?, managedIdentityClientId? })
new FoundryAnthropicTransport({ apiKey? | credentials? | accessToken? | getAccessToken?,
                                resource? | baseUrl?, hosting?, apiVersion?, betas?,
                                scope?, managedIdentityClientId? })
new VertexAnthropicTransport({ projectId, location, baseUrl?, apiVersion?,
                               credentials? | accessToken? | getAccessToken? })
```

All accept `timeoutMs` and `fetchImpl`. Equivalent factories exist as
`transports.openai(config)` and so on.

`AnthropicTransport` sends the key as `Authorization: Bearer`, strips any
`authorization` or `x-api-key` that arrived on the envelope, and reports
`capabilities.responseState: false`. `apiVersion` overrides the
`anthropic-version` header the dialect writes (`2023-06-01`); `betas` becomes
`anthropic-beta`; `workspaceId` becomes `anthropic-workspace-id`.

`FoundryOpenAITransport` is the `openai` dialect behind a Microsoft Foundry
resource's v1 route: `https://{resource}.services.ai.azure.com/openai/v1/*`, also
served by a classic `openai.azure.com` host. It takes `resource` or `baseUrl`
(not both; a trailing `/openai` or `/openai/v1` is dropped), sends a key as
`api-key` or an Entra ID token as `Authorization: Bearer`, strips any
`authorization`, `x-api-key` or `api-key` on the envelope, and reports the full
capability set. It rewrites nothing: every path, known to the dialect or not, is
forwarded under the prefix.

`FoundryAnthropicTransport` is the same dialect behind a Microsoft Foundry
resource: `https://{resource}.services.ai.azure.com/anthropic/v1/*`. It takes
`resource` or `baseUrl` (not both), sends a key as `x-api-key` or an Entra ID
token as `Authorization: Bearer` (below), strips any
`authorization`, `x-api-key` or `api-key` on the envelope, and reports
`models: false` (Foundry has no Models API) and `responseState: false`. `hosting`
is `'azure'` (default) or `'anthropic'`; only the latter has a Files API, so
`capabilities.files` follows it and a file operation on an Azure-hosted deployment
is refused with `invalid_request` before any request is made. `body.model` is the
deployment name.

`VertexAnthropicTransport` reaches Claude on Vertex AI (Google managed) at
`https://{host}/v1/projects/{p}/locations/{l}/publishers/anthropic/models/{m}:rawPredict`,
with the same hosts and OAuth as `GeminiEnterpriseTransport`. It **requires**
`encodeOptions: { surface: 'anthropic.vertex' }` on the `Helix` instance: that
surface of the `anthropic` dialect puts the model and the verb in the path and
`anthropic_version` in the body, and the transport only carries the path over —
it reads no body. A request on the default surface (`/v1/messages`) is refused
with `invalid_request` naming the option. Reports `models: false`, `files: false`
and `responseState: false`; those routes are refused before the network.

### `GeminiEnterpriseTransport` in detail

Speaks the `gemini` dialect. `location` is a region (`us-central1`) or `global`,
and picks the host unless `baseUrl` overrides it. `publisher` defaults to
`google`; Model Garden also serves `meta`, `anthropic` and others, one publisher
per transport.

Authentication resolves in this order, and `prepare()` is async because of it:

1. `accessToken` — used as given, never refreshed.
2. `getAccessToken()` — return a string, or `{ token, expiresAt }` to be cached.
3. `credentials` — a parsed service account key. Helix signs the RS256 JWT with
   `crypto.subtle` and exchanges it, caching until expiry.
4. Nothing — the GCE/Cloud Run metadata server.

`capabilities` reports `responseState: false` (no Interactions surface) and
`files` only when `bucketUri` is set. Asking for either anyway throws
`invalid_request` naming the alternative.

```ts
export declare class GoogleAuth {
  constructor(config?: GoogleAuthConfig);
  token(): Promise<string>;
  tokenWithExpiry(): Promise<AccessToken>;
}
```

Exported for its own sake: reaching a sibling Google API needs exactly this, and
should not require adding `google-auth-library`.

### Microsoft Entra ID on the Azure transports

`AzureTransport`, `FoundryOpenAITransport` and `FoundryAnthropicTransport` take
`apiKey` **or** an Entra ID credential, never both (`invalid_request`
from the constructor). Without `apiKey`, the token goes in `Authorization:
Bearer` and resolves in the same order as Google's:

1. `accessToken` — used as given, never refreshed.
2. `getAccessToken()` — return a string, or `{ token, expiresAt }` to be cached.
   The one-liner over `@azure/identity`: `getToken(scope)` gives
   `{ token, expiresOnTimestamp }`.
3. `credentials` — a service principal `{ tenantId, clientId, clientSecret,
   authorityHost? }`, exchanged with a `client_credentials` grant. No
   cryptography.
4. Nothing — the host's managed identity: the `IDENTITY_ENDPOINT` the platform
   publishes on App Service, Functions and Container Apps, otherwise IMDS at
   `169.254.169.254`, probed with a one-second timeout. `managedIdentityClientId`
   selects a user-assigned identity.

`scope` defaults per transport — `https://ai.azure.com/.default` on the two
Foundry doors, `https://cognitiveservices.azure.com/.default` on `AzureTransport` — and a managed
identity endpoint is asked for the same string without `/.default`. Workload
Identity on AKS and Azure Arc read files, so they go through `getAccessToken`.

```ts
export declare class AzureAuth {
  constructor(config: AzureAuthConfig & { scope: string });
  token(): Promise<string>;
  tokenWithExpiry(): Promise<AccessToken>;
}

export declare abstract class BearerAuth {
  token(): Promise<string>;
  tokenWithExpiry(): Promise<AccessToken>;
  protected abstract mint(): Promise<{ token: string; expiresAt: number }>;
}

export interface AccessToken {
  token: string;
  expiresAt?: number; // epoch ms
}
```

`BearerAuth` is the cache, the expiry margin and the single in-flight mint that
`GoogleAuth` and `AzureAuth` share; a third vendor would extend it and write
`mint()` only.

`tokenWithExpiry()` is `token()` plus when the token expires, for a caller that
keeps its own cache across instances. `expiresAt` is the real expiry — what the
vendor said, with the 60-second refresh margin **not** taken off, so on a
metadata server it is whatever the token has left. It is absent when unknown: a
static `accessToken`, or a `getAccessToken` that returns a bare string.

### Why `send` does not throw on a 4xx

Only a dialect can read its provider's error body, and there is a lot hidden in
there — Google reports an invalid API key as HTTP 400 `INVALID_ARGUMENT`, with the
truth in `details[].reason`. So a 429 is a `WireResponse` with `status: 429`, and
`decodeResponse` is what turns it into a `HelixError`.

A failure with *no* response — DNS, refused connection, timeout — does throw,
because there is no `WireResponse` to return.

---

## 3. Dialects

```ts
import { dialects } from '@axium-lab/helix';

dialects.openai     // ✅ two surfaces
dialects.gemini     // ✅ two surfaces
dialects.anthropic  // ✅ one surface, `anthropic.messages`
```

The registry is a complete `Record<DialectName, Dialect>`, so a missing entry is
a compile error rather than an `undefined` at runtime.

```ts
interface Dialect {
  readonly name: DialectName;
  /** Used by the SDK, which builds requests with no incoming surface to preserve. */
  readonly defaultSurface: WireSurface;

  /** Throws HelixError: `not_found` for an unserved path, `invalid_request` for a bad body. */
  decodeRequest(req: WireRequest): DecodedRequest;
  encodeRequest(op: DecodedRequest, opts?: EncodeOptions): EncodedRequest;
  /** Throws HelixError when the response carries an error status. */
  decodeResponse(res: WireResponse, op: DecodedRequest): DecodedResponse;
  encodeResponse(res: DecodedResponse, op: DecodedRequest): WireResponse;

  decodeStream(chunks: AsyncIterable<Uint8Array>, op: DecodedRequest): AsyncIterable<HelixEvent>;
  encodeStream(events: AsyncIterable<HelixEvent>, op: DecodedRequest): AsyncIterable<Uint8Array>;

  encodeError(err: HelixError): WireResponse;
}
```

`encodeRequest` returns a **complete** `WireRequest` — method, path, query, headers,
body — not just a body. That is what lets Gemini put the model in the URI while
OpenAI puts it in the body.

Both streaming methods take `op` because **the streaming format differs per
surface, not just per dialect**: `chat/completions` emits `chat.completion.chunk`
terminated by `[DONE]`, while `/v1/responses` emits ten named SSE events and no
sentinel.

`encodeError` exists because a proxy that translates successes but returns
foreign-shaped errors breaks client SDKs, which `catch` on concrete shapes.

### Wire

```ts
interface WireRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;                          // dialect-relative, never absolute
  query?: Record<string, string>;
  headers?: Record<string, string>;      // lowercase keys, by contract
  body?: unknown;                        // JSON, string, bytes or MultipartBody
}

interface WireResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

interface MultipartBody {
  kind: 'multipart';
  parts: MultipartPart[];
}

interface MultipartPart {
  name: string;
  value: string | Uint8Array;
  filename?: string;      // its presence makes the part an attachment
  contentType?: string;
}
```

`MultipartBody` is plain data rather than a `FormData` so dialects stay
inspectable and testable; the transport builds the real thing at the last moment,
and removes any `content-type` so `fetch` can generate the boundary.

### Operations

```ts
type DecodedOperation =
  | { operation: 'responses.create'; stream: boolean; request: HelixRequest }
  | { operation: 'models.list' }
  | { operation: 'models.get'; model: string }
  | { operation: 'files.create'; file: FilesCreateParams }
  | { operation: 'files.get'; fileId: string }
  | { operation: 'files.delete'; fileId: string }
  | { operation: 'files.list' };

type DecodedRequest = DecodedOperation & { source: RequestSource };

type DecodedResponse =
  | { operation: 'responses.create'; response: HelixResponse }
  | { operation: 'models.list'; models: ModelInfo[] }
  | { operation: 'models.get'; model: ModelInfo }
  | { operation: 'files.create'; file: FileObject }
  | { operation: 'files.get'; file: FileObject }
  | { operation: 'files.list'; files: FileObject[] }
  | { operation: 'files.delete'; deleted: { id: string; deleted: true } };

/** Narrows for a caller that knows what it asked for. Throws if the arm differs. */
function expectOperation<K extends HelixOperationName>(
  decoded: DecodedResponse,
  operation: K,
  provider?: string,
): Extract<DecodedResponse, { operation: K }>;
```

A **proxy passes the `DecodedResponse` straight through** from `decodeResponse` to
`encodeResponse` — it does not necessarily know which operation it is relaying.
Only the SDK, which always does, narrows with `expectOperation`.

### Fidelity loss

```ts
interface EncodeOptions {
  onUnsupported?: 'ignore' | 'warn' | 'throw';   // default: 'warn'
}

interface EncodedRequest {
  wire: WireRequest;
  warnings: HelixWarning[];   // empty array, never undefined
}

interface HelixWarning {
  code: 'unsupported_param' | 'unsupported_content' | 'lossy_conversion' | 'dropped_passthrough';
  message: string;
  param?: string;
}
```

Real cases this reports rather than swallowing: `top_k` going to OpenAI,
`parallel_tool_calls` going to Gemini, `expires_after` going to Gemini Files, and
JSON Schema keys Gemini rejects — including `additionalProperties`, which OpenAI's
own structured-output documentation recommends.

### Usage mappers

```ts
function decodeGenerateUsage(raw: unknown): HelixUsage | undefined;     // usageMetadata
function decodeInteractionUsage(raw: unknown): HelixUsage | undefined;  // total_* names
function decodeChatUsage(raw: unknown): HelixUsage | undefined;         // prompt/completion
function decodeResponsesUsage(raw: unknown): HelixUsage | undefined;    // already IR names
function decodeMessagesUsage(raw: unknown): HelixUsage | undefined;     // adds the cache counts in
```

Vocabulary translation on its own, for a caller that has the provider's usage
object but no `DecodedRequest` — a proxy forwarding a stream verbatim never builds
one, so `decodeResponse` is out of reach, and `decodeRequest` throws on requests it
is otherwise forwarding fine. Pass whatever the provider wrote: the last SSE frame's
`usageMetadata`, the `interaction.completed` event's `usage`, or `body.usageMetadata`
/ `body.usage` at the root.

`undefined` means **no usage object was reported**, which is not the same as zero: a
stream the client cut before the usage frame must not be billed as a free call. An
object that reports nothing still decodes to `{0,0,0}`. Use `emptyUsage()` to
collapse the two when a required `HelixUsage` is what you need.

One function per *surface* rather than a method on `Dialect`: a new method would
break every third-party dialect, and `Dialect` is per dialect while these
vocabularies are per surface — `gemini.generate` and `gemini.interactions` do not
share one.

---

## 4. Core

```ts
class HelixError extends Error {
  category: HelixErrorCategory;
  provider: string;
  httpStatus: number;                    // always a number
  requestId?: string;
  meta?: Record<string, unknown>;        // raw provider body
  /** Whether retrying could plausibly succeed. */
  get retryable(): boolean;
}

function isHelixError(err: unknown): err is HelixError;
function defaultStatusFor(category: HelixErrorCategory): number;

const HelixObject: { Response: 'response'; Model: 'model'; File: 'file' };
```

Categories: `auth_error`, `permission_denied`, `not_found`, `rate_limit`,
`quota_exceeded`, `content_filter`, `invalid_request`, `server_error`, `timeout`,
`connection_error`, `unknown`.

`httpStatus` is never `undefined`: with no HTTP response it falls back to `502`
for `connection_error`, `504` for `timeout` and the category's own status
otherwise, so it stays forwardable as-is.

`isHelixError` checks a `Symbol.for` brand rather than using `instanceof`, so it
still works when a consumer ends up with two copies of the package.

### Streaming helpers

```ts
class ResponseAccumulator {
  constructor(provider: string, raw?: unknown);
  push(event: HelixEvent): void;
  /** Callable mid-stream, for progressive rendering. Does not consume buffers. */
  build(): HelixResponse;
  get done(): boolean;
}

/** Drains a stream into one response. */
function eventsToResponse(
  events: AsyncIterable<HelixEvent>,
  provider: string,
): Promise<HelixResponse>;
```

```ts
const res = await eventsToResponse(helix.responses.stream(params), 'openai');
```

---

## 5. The IR

A **superset of the wire**, not an ergonomic simplification — ergonomics live in
the `Helix` class.

```ts
interface HelixRequest {
  model: string;
  input: InputMessage[];
  instructions?: string;
  tools?: HelixTool[];
  tool_choice?: HelixToolChoice;
  parallel_tool_calls?: boolean;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  max_output_tokens?: number;
  stop?: string[];
  seed?: number;
  n?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  text?: { format?: HelixResponseFormat };
  reasoning?: { effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'; max_tokens?: number };
  user?: string;
  /** Whatever the source dialect did not recognise, kept verbatim. */
  passthrough?: Record<string, unknown>;
}
```

Content parts are shared between input and output, so replaying a turn is a move
rather than a conversion:

```ts
type InputContentPart = InputText | InputFile | InputToolCall | InputToolResult;
type OutputContentPart = OutputText | OutputRefusal | OutputToolCall | OutputReasoning;
```

`InputToolResult` carries **both** `tool_call_id` and `name`, because OpenAI
correlates by id and Gemini correlates by name only. `InputToolCall` carries both
`arguments` (parsed) and `raw_arguments` (verbatim), because OpenAI sends a JSON
string and Gemini sends an object.

```ts
interface HelixResponse {
  id: string;
  object: 'response';
  created_at: number | null;             // null: Gemini sends no timestamp
  completed_at: number | null;
  status: 'completed' | 'incomplete' | 'in_progress' | 'failed';
  finish_reason: HelixFinishReason | null;
  error: unknown | null;
  model: string;
  output: OutputItem[];                  // can be empty: a Gemini safety block has no content
  output_text: string;
  usage: HelixUsage;
  metadata: { provider: string; raw: unknown };
}
```

`finish_reason` is **derived, never trusted**: OpenAI reports a tool call as
`tool_calls` while Gemini reports the identical event as `STOP`, and `/v1/responses`
sends no finish reason at all.

```ts
interface HelixUsage {
  input_tokens: number;                  // required, default 0: providers omit rather than send 0
  output_tokens: number;
  total_tokens: number;
  input_tokens_details?: {
    cached_tokens?: number;
    tool_use_tokens?: number;            // gemini only; OpenAI reports no equivalent
    audio_tokens?: number;
  };
  output_tokens_details?: {
    reasoning_tokens?: number;
    audio_tokens?: number;
  };
}
```

`tool_use_tokens` sits under the input details because Google counts it as input —
"tokens in the results from tool executions, which are provided back to the model as
input" — and it is here at all because on `generateContent` the total is the sum of
prompt, candidates, tool-use **and** thoughts, so without it the difference between
`input_tokens + output_tokens` and `total_tokens` has no name.

The per-modality breakdown arrays are **not** modelled — `promptTokensDetails` and
friends on `generateContent`, `input_tokens_by_modality` and friends on Interactions.
They are one provider's shape and stay reachable through `metadata.raw`.

### Events

```ts
type HelixEvent =
  | { type: 'response.start'; id: string; model: string; created_at: number | null }
  | { type: 'content.start'; output_index: number; content_index: number; part: OutputContentPart }
  | { type: 'content.delta'; output_index: number; content_index: number; delta: HelixDelta }
  | { type: 'content.stop'; output_index: number; content_index: number }
  | { type: 'response.delta'; finish_reason?: HelixFinishReason; usage?: HelixUsage }
  | { type: 'response.done'; response: HelixResponse }
  | { type: 'error'; error: HelixError };

type HelixDelta =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_arguments'; partial: string };
```

`tool_arguments` carries a fragment that is **not valid JSON on its own** —
concatenate before parsing. OpenAI streams them in pieces; Gemini sends them whole,
so its encoder buffers until the block closes and its decoder emits a single delta.

A mid-stream failure is an `error` **event**, not a thrown exception: the consumer
may already have rendered half an answer, and throwing would discard that context.

---

## 6. Exported surface

```ts
// values — classes and functions, not types
Helix, Responses, Files, Models, Test
HttpTransport, OpenAITransport, OpenAICompatibleTransport
GeminiTransport, GeminiEnterpriseTransport, AzureTransport, AnthropicTransport
FoundryOpenAITransport, FoundryAnthropicTransport, VertexAnthropicTransport
transports, GoogleAuth, AzureAuth, BearerAuth
dialects, openaiDialect, geminiDialect, anthropicDialect
decodeGenerateUsage, decodeInteractionUsage, decodeChatUsage, decodeResponsesUsage
decodeMessagesUsage
ResponseAccumulator, eventsToResponse, emptyUsage
HelixError, isHelixError, defaultStatusFor, expectOperation
HelixObject, FULL_CAPABILITIES, normalizeHeaders, isMultipartBody
parseSse, formatSse, resolveUrl, DEFAULT_TIMEOUT_MS

// entry and configuration
HelixConfig, Capabilities, Dialect, DialectName, Transport

// wire
WireRequest, WireResponse, HttpMethod, MultipartBody, MultipartPart
DecodedRequest, DecodedOperation, DecodedResponse, HelixOperationName
EncodedRequest, EncodeOptions, HelixWarning, HelixWarningCode
RequestSource, WireSurface

// request IR
HelixRequest, InputMessage, InputContentPart, InputText, InputFile
InputToolCall, InputToolResult, HelixTool, HelixToolChoice
HelixResponseFormat, HelixRole

// response IR
HelixResponse, HelixResponseMetadata, OutputItem, OutputMessage
OutputContentPart, OutputText, OutputRefusal, OutputToolCall, OutputReasoning
HelixUsage, HelixResponseStatus, HelixFinishReason

// streaming
HelixEvent, HelixEventType, HelixDelta, ResponseStartEvent, ContentStartEvent
ContentDeltaEvent, ContentStopEvent, ResponseDeltaEvent, ResponseDoneEvent, ErrorEvent

// resources
FileObject, FilesCreateParams, HelixFilePurpose, HelixFileStatus, ModelInfo

// errors
HelixError, HelixErrorCategory, HelixErrorInit
```

`Dialect` and `Transport` are public on purpose: a dialect or an endpoint can be
added from outside without modifying the package.

### Subpath exports

```ts
import { … } from '@axium-lab/helix';              // everything
import { dialects } from '@axium-lab/helix/dialects';
import { … } from '@axium-lab/helix/transports';
import type { … } from '@axium-lab/helix/core';
```

---

## 7. How Axium consumes it

```ts
const decoded  = dialects.openai.decodeRequest(wireIn);        // client speaks OpenAI
const { wire } = dialects.gemini.encodeRequest(decoded);       // provider speaks Gemini
const upstream = await transport.send(wire);
const ir       = dialects.gemini.decodeResponse(upstream, decoded);
const wireBack = dialects.openai.encodeResponse(ir, decoded);  // back to OpenAI
```

On failure, the last line becomes `dialects.openai.encodeError(err)`.

Streaming is the same shape:

```ts
const events   = dialects.gemini.decodeStream(transport.sendStream(wire), decoded);
const outbound = dialects.openai.encodeStream(events, decoded);   // SSE bytes
```

When the response is **not** translated — the proxy pipes the provider's bytes
straight through — the IR is never built, so accounting goes through the usage
mappers instead:

```ts
const usage = decodeInteractionUsage(lastEvent.interaction?.usage);  // HelixUsage | undefined
if (usage) log(usage);                                               // undefined: nothing reported
```

---

## Open decisions

1. **`createHelix` as an alias** of the class. Recommendation: the class only.
2. **`passthrough` on `HelixResponse`.** Provider extras on a response survive only
   in `metadata.raw`. Deferred until a concrete loss justifies the change.
3. **Explicit target surface in `EncodeOptions`.** Today `encodeRequest` infers it
   from the source, so there is no way to say "translate this to `/responses`".
4. **`detectDialect(wire)`** — only needed if Axium wants a catch-all route rather
   than per-dialect prefixes.
5. **`translate({ from, to, request })`** — the proxy shortcut, still unwritten;
   the five lines above are the whole of it.
6. **`normalizeHeaders` lives in `core/`** though its natural home is `transports/`.
