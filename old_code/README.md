# @axium-lab/helix

Unified TypeScript interface for multiple LLM providers — OpenAI, Azure OpenAI, Gemini and Gemini Enterprise (Vertex AI) — behind a single factory and one response shape.

Helix mirrors the OpenAI **Responses API** vocabulary (`input_text`, `output_text`, `file_id`, `object`) so switching providers is a config change, not a rewrite. Every provider returns the same `HelixResponse`, the same `FileObject`, and throws the same `HelixError`.

> **Status: pre-1.0 (`0.1.0`).** The public API is unstable. Per the conventions in [`CHANGELOG.md`](./CHANGELOG.md), minor bumps signal BREAKING changes and patch bumps are safe.

---

## Requirements

- Node.js `>= 22` (native `fetch`, `File`, `Blob`)
- TypeScript `>= 5.x` (types ship with the package)

## Installation

The package is published to GitHub Packages under the `@axium-lab` scope, so npm needs to be pointed at that registry. Copy [`.npmrc.example`](./.npmrc.example) to `.npmrc` and export a `GITHUB_TOKEN` with `read:packages`:

```ini
@axium-lab:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```bash
npm install @axium-lab/helix
```

Both ESM (`import`) and CJS (`require`) builds are shipped.

---

## Quick start

```ts
import { createHelix, isHelixError } from '@axium-lab/helix';

const helix = createHelix({
  provider: 'openai',
  apiKey: process.env.HELIX_OPENAI_API_KEY,
});

try {
  const res = await helix.responses.create({
    model: 'gpt-4o-mini',
    instructions: 'Be concise.',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Describe a cat.' }] },
    ],
    max_output_tokens: 100,
    temperature: 0.5,
  });

  console.log(res.output_text);
} catch (err) {
  if (isHelixError(err)) {
    console.error(err.category, err.httpStatus, err.message);
  }
}
```

Swapping to another provider only changes the object handed to `createHelix` — the call above stays identical.

---

## Providers

`createHelix(config)` takes a discriminated union on `provider`. TypeScript enforces the fields each one needs.

```ts
// OpenAI — also reaches any OpenAI-compatible endpoint via `baseUrl`
createHelix({ provider: 'openai', apiKey, baseUrl: 'https://api.groq.com/openai/v1' });

// Azure OpenAI
createHelix({ provider: 'azure', apiKey, baseUrl: 'https://<resource>.openai.azure.com/', apiVersion: '2024-10-01-preview' });

// Gemini (Google AI Studio)
createHelix({ provider: 'gemini', apiKey });

// Gemini Enterprise (Vertex AI) — service account, no apiKey
createHelix({
  provider: 'gemini-enterprise',
  projectId: 'my-gcp-project',
  location: 'europe-west4',
  credentials: JSON.parse(readFileSync('./key.json', 'utf8')),
  bucketUri: 'gs://my-bucket/helix/', // required for files.*
});
```

| Field | `openai` | `azure` | `gemini` | `gemini-enterprise` |
|---|---|---|---|---|
| `apiKey` | ✅ | ✅ | ✅ | — |
| `baseUrl` | optional | **required** | optional | — |
| `apiVersion` | — | **required** | — | — |
| `projectId` / `location` / `credentials` | — | — | — | **required** |
| `bucketUri` | — | — | — | optional (needed by `files.*`) |

For Azure, `model` in `responses.create` is the **deployment name**, not the base model id.

There is no `provider: 'custom'` — an OpenAI-compatible vendor (Mistral, Groq, Ollama, OpenRouter…) is reached with `provider: 'openai'` plus `baseUrl`. Note that `files.*` will then hit that backend, which may not implement it.

---

## API

```ts
interface Helix {
  responses: { create(params: ResponsesCreateParams): Promise<HelixResponse> };
  files: {
    create(params: FilesCreateParams): Promise<FileObject>;
    get(id: string): Promise<FileObject>;
    list(): Promise<FileObject[]>;
    delete(id: string): Promise<{ id: string; deleted: true }>;
  };
  models: { list(): Promise<ModelInfo[]> };
  test: { connection(): Promise<boolean> };
}
```

### `responses.create`

```ts
interface ResponsesCreateParams {
  model: string;
  input: InputMessage[];              // role + content parts
  instructions?: string;              // system prompt
  temperature?: number;
  max_output_tokens?: number;
  text?: { format?: HelixResponseFormat };
}
```

Content parts are `{ type: 'input_text', text }` or `{ type: 'input_file', file_id?, file_data? }`.

The reply is always a `HelixResponse`:

```ts
{
  id: string;
  object: 'response';
  created_at: number | null;
  completed_at: number | null;
  status: 'completed' | 'incomplete' | 'in_progress' | 'failed';
  finish_reason: 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use'
               | 'content_filter' | 'refusal' | 'error' | null;
  error: unknown | null;
  model: string;
  output: OutputItem[];               // v0: message items only
  output_text: string;                // flattened convenience field
  usage: HelixUsage;                  // input/output/total tokens
  metadata: { [provider]: unknown };  // untouched raw provider payload
}
```

`metadata` is keyed by provider name and carries the raw upstream response — an escape hatch for anything Helix does not normalize yet (ADR-0008).

### Structured output

```ts
const res = await helix.responses.create({
  model: 'gemini-2.5-flash',
  input: [{ role: 'user', content: [{ type: 'input_text', text: 'Invent a book.' }] }],
  text: {
    format: {
      type: 'json_schema',
      name: 'book',
      schema: {
        type: 'object',
        properties: { title: { type: 'string' }, summary: { type: 'string' } },
        required: ['title', 'summary'],
        additionalProperties: false,
      },
      strict: true,
    },
  },
});

const book = JSON.parse(res.output_text);
```

`format` also accepts `{ type: 'text' }` and `{ type: 'json_object' }`.

### Files

```ts
const uploaded = await helix.files.create({
  file: new File([bytes], 'report.pdf', { type: 'application/pdf' }),
  purpose: 'user_data',
});

const answer = await helix.responses.create({
  model: 'gpt-4o-mini',
  input: [{
    role: 'user',
    content: [
      { type: 'input_text', text: 'Summarize this document.' },
      { type: 'input_file', file_id: uploaded.id },
    ],
  }],
});

await helix.files.delete(uploaded.id);
```

Upload-then-reference-by-`file_id` is the portable path and works on every provider. Provider-specific behaviour:

| | `openai` | `azure` | `gemini` | `gemini-enterprise` |
|---|---|---|---|---|
| `files.*` backend | Files API | Files API | Files API (48 h fixed retention) | Google Cloud Storage |
| `file_id` format | `file-…` | `file-…` | `files/…` | `gs://bucket/object` |
| Inline `file_data` | passed through to the SDK | passed through to the SDK | ❌ not supported | ❌ throws `invalid_request` |
| `purpose` / `expires_after` | honoured | honoured | silently ignored | stored as metadata |
| Extra requirement | — | — | — | `bucketUri` in the config |

### Models and connectivity

```ts
const models = await helix.models.list();  // ModelInfo[], sorted by id
const ok = await helix.test.connection();  // boolean, never throws
```

Azure lists deployments through a native `fetch` against `/openai/deployments` with a **hardcoded** `api-version=2023-03-15-preview`, deliberately decoupled from `config.apiVersion`: newer versions return 404 for that endpoint even when they are valid for inference (ADR-0004).

---

## Error handling

Everything thrown by Helix is a `HelixError` — SDK exceptions, network failures and raw-fetch paths are all funnelled through per-provider mappers into one class.

```ts
class HelixError extends Error {
  category: HelixErrorCategory;
  provider: HelixProviderKind;
  httpStatus: number;         // always a number
  requestId?: string;
  meta?: Record<string, unknown>;  // raw provider body
  cause?: unknown;
}
```

Categories: `auth_error`, `permission_denied`, `not_found`, `rate_limit`, `quota_exceeded`, `content_filter`, `invalid_request`, `server_error`, `timeout`, `connection_error`, `unknown`.

`httpStatus` falls back to `502` for `connection_error`, `504` for `timeout` and `500` otherwise when the provider gave no HTTP response — so it can be forwarded straight to a client:

```ts
catch (err) {
  if (isHelixError(err)) {
    res.status(err.httpStatus).json({ error: err.category, message: err.message });
  }
}
```

Full mapping table and per-provider quirks: [`docs/errors/error-flow.md`](./docs/errors/error-flow.md).

---

## Development

```bash
npm install
npm run build        # tsup → dist/esm + dist/cjs
npm run dev          # tsx watch on tests/manual.ts, loads .env
```

### Tests

```bash
npm test                 # everything
npm run test:unit        # tests/unit — mocked SDKs, no network
npm run test:mock        # tests/mock-server — real HTTP against llm-mock
npm run test:integration # tests/integration — real providers, needs credentials
```

Environment layout:

- [`env.example`](./env.example) → copy to `.env` for the manual script (`npm run dev`).
- [`.env.test`](./.env.test) → committed on purpose, no secrets. Points at the public [llm-mock](https://github.com/axium-lab/llm-mock) server so the mock suite runs with no credentials and no cost.
- `.env.test.local` → git-ignored, wins over `.env.test`. Real provider keys go here; each integration suite self-skips when its variables are absent.

To run the mock suite offline:

```bash
docker run --rm -p 3000:3000 ghcr.io/axium-lab/llm-mock
# then, in .env.test.local:
HELIX_MOCK_BASE_URL=http://localhost:3000
```

---

## Architecture

```
src/
  createHelix.ts          factory + error wrapping
  core/                   public contract — types, HelixError, HelixObject
  internal/providers/     one folder per provider
    _shared/              mappers shared by OpenAI-wire providers
```

`core/` is the contract, `internal/` is replaceable. Adapters never invent public types: new resources get their kind in `HelixObject`, not in the adapter.

Design decisions live in [`docs/adr/`](./docs/adr/README.md) as Nygard ADRs — read [ADR-0002](./docs/adr/0002-helix-public-api-redesign.md) for the shape of the public API and [ADR-0006](./docs/adr/0006-helix-error-model.md) for the error model.

---

## License

UNLICENSED — private to Axium Lab.
