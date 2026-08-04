# Helix — superficie pública

> Diseño de la API del paquete para la reescritura (rama `refactor`).
> Documento de trabajo: lo que está decidido va en presente; lo que no, en
> [Decisiones abiertas](#decisiones-abiertas).

Helix es un paquete npm sin servidor ni proceso propio. Cubre dos casos de uso
desde el mismo motor: **traducción entre dialectos** (la consume **Axium**, que
es quien expone HTTP) y **SDK agnóstico** (lo consume código de aplicación).

## Convención

**Clases donde hay estado o configuración; objetos planos donde son funciones puras.**

```ts
new Helix({ transport })                    // lleva config → clase
new AzureTransport({ apiKey, baseUrl })     // lleva credenciales → clase
dialects.openai.decodeRequest(wire)         // función pura → objeto plano
```

Los dialectos no tienen nada que instanciar: no guardan credenciales, no tocan la
red y son deterministas.

---

## 1. `Helix` — el SDK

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

  /** @internal — todo recurso pasa por aquí; único punto de mapeo a HelixError */
  protected request<T>(op: DecodedRequest): Promise<T>;
}
```

Que el mapeo de errores viva en un único método heredado sustituye al
`wrapError(adapter.files, mapError)` de la v0.1, que obligaba a envolver cada
recurso a mano y a acordarse de hacerlo con cada recurso nuevo.

`Helix` es extensible por diseño: `class AxiumHelix extends Helix` permite añadir
telemetría, caché o rate limiting en el proyecto padre sin que Helix lo sepa.

### Recursos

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
  connection(): Promise<boolean>;   // nunca lanza
}
```

### Uso

```ts
const res = await helix.responses.create({ model, input });

for await (const ev of helix.responses.stream({ model, input })) { /* … */ }

const f = await helix.files.create({ file });
await helix.files.delete(f.id);

const models = await helix.models.list();
```

`helix.capabilities` es **síncrono** y no consume red: permite responder «este
provider no soporta files» sin gastar una llamada.

---

## 2. Transports — auth, URL y quirks de endpoint

Un transport es **(dialecto de wire) + (transporte/auth) + (endpoint)**. Es lo que
disuelve la confusión de ejes de la v0.1: `azure` no es un dialecto, es un
endpoint que habla dialecto OpenAI con su propia auth.

```ts
interface Transport {
  readonly dialect: DialectName;         // qué wire habla este endpoint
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

Azúcar equivalente, si se prefiere la forma corta en el sitio de uso:

```ts
transports.openai({ apiKey })
transports.azure({ apiKey, baseUrl, apiVersion })
transports.vertex({ projectId, location, credentials })
```

Casos que el eje resuelve sin código nuevo: `VertexTransport` sirve
`capabilities.files` por Google Cloud Storage; `AzureTransport` inyecta
`api-version`; cualquier vendor compatible con OpenAI entra por
`OpenAICompatibleTransport`.

---

## 3. Dialects — traducción pura, sin red

```ts
import { dialects } from '@axium-lab/helix';

dialects.openai
dialects.anthropic
dialects.gemini
```

Los tres tienen **paridad completa**: los mismos métodos en ambas direcciones, sin
dialecto de segunda. `anthropic` es nuevo en el refactor (no existía en la v0.1) y
su papel adicional es servir de prueba de que el diseño admite un formato nuevo
sin tocar `core/`.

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

Funciones puras, testeables con fixtures y sin credenciales.

`encodeRequest` devuelve un `WireRequest` **completo**, no solo el body: es lo que
permite que Gemini ponga el modelo en la URI (`/v1beta/models/x:generateContent`)
y OpenAI en el body, cada dialecto decidiendo su propia forma HTTP.

`decodeResponse` y `encodeResponse` reciben el `DecodedRequest` porque interpretar
una respuesta suele exigir contexto de la petición: el modelo pedido, si era
stream, el schema solicitado.

`encodeError` existe porque un proxy que traduce respuestas correctas pero
devuelve errores en formato ajeno rompe los SDKs de los clientes, que hacen
`catch` sobre shapes concretos.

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

Los `headers` son parte del contrato, no un extra: `anthropic-version` cambia el
shape esperado, la auth vive ahí (`x-api-key` / `Authorization` / `api-key`) y
`Accept: text/event-stream` puede ser la única señal de streaming.

### `DecodedRequest`

El `path` es lo único que revela qué operación se ha pedido, así que el resultado
lo declara y el consumidor hace `switch` sin adivinar:

```ts
type DecodedRequest =
  | { operation: 'responses.create'; stream: boolean; request: HelixRequest }
  | { operation: 'models.list' }
  | { operation: 'models.get'; model: string }
  | { operation: 'files.create'; file: HelixFileUpload }
  | { operation: 'files.get' | 'files.delete'; fileId: string }
  | { operation: 'files.list' };
```

### Pérdida de fidelidad, explícita

La traducción cross-dialect no es lossless: `logprobs` de OpenAI no existe en
Gemini. La política es parte de la interfaz, no un comportamiento implícito.

```ts
interface EncodeOptions {
  onUnsupported?: 'ignore' | 'warn' | 'throw';   // default: 'warn'
}

interface EncodedRequest {
  wire: WireRequest;
  warnings: HelixWarning[];    // [{ code: 'unsupported_param', param: 'logprobs' }]
}
```

Axium puede propagar esos warnings en un header y así enterarse de qué se pierde
en producción, en lugar de descubrirlo por un ticket.

### Atajo

```ts
await translate({ from: dialects.openai, to: transport, request: wireIn });
```

---

## 4. Core — contrato y helpers

```ts
import { HelixError, isHelixError, HelixObject } from '@axium-lab/helix';
```

```ts
class HelixError extends Error {
  category: HelixErrorCategory;
  provider: string;
  httpStatus: number;                    // siempre un número
  requestId?: string;
  meta?: Record<string, unknown>;        // body crudo del provider
  cause?: unknown;
}

isHelixError(err): err is HelixError

HelixObject.Response | HelixObject.File | HelixObject.Model
```

Categorías: `auth_error`, `permission_denied`, `not_found`, `rate_limit`,
`quota_exceeded`, `content_filter`, `invalid_request`, `server_error`, `timeout`,
`connection_error`, `unknown`.

`httpStatus` nunca es `undefined`: cuando el provider no dio respuesta HTTP cae a
`502` para `connection_error`, `504` para `timeout` y `500` en el resto, de modo
que sea reenviable tal cual.

---

## 5. IR — el modelo intermedio

El IR es **superset del wire**, no una simplificación ergonómica. La ergonomía
vive en la clase `Helix`; el IR prioriza fidelidad.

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

  passthrough?: Record<string, unknown>;   // lo que el dialecto no reconoció
}
```

`passthrough` es lo que evita la pérdida silenciosa: lo que `decodeRequest` no
sabe mapear no se descarta, se conserva, y `encodeRequest` decide si lo reenvía.

`metadata` en las respuestas es `{ provider: string; raw: unknown }` — nunca un
`Record<ProviderKind, …>` cerrado, que obligaba al tipo público a conocer la lista
de providers.

---

## 6. Tipos exportados

```ts
// entrada y configuración
Helix, HelixConfig, Capabilities
Dialect, DialectName, Transport

// wire
WireRequest, WireResponse
DecodedRequest, EncodedRequest, EncodeOptions, HelixWarning

// IR de petición
HelixRequest, InputMessage, InputContentPart, InputText, InputFile
HelixTool, HelixToolChoice, HelixResponseFormat, HelixRole

// IR de respuesta
HelixResponse, OutputItem, OutputMessage, OutputToolCall
OutputContentPart, OutputTextPart, RefusalPart
HelixEvent, HelixUsage, HelixResponseStatus, HelixFinishReason

// recursos
FileObject, FilesCreateParams, HelixFileUpload
HelixFilePurpose, HelixFileStatus, ModelInfo

// errores
HelixError, HelixErrorCategory
```

Los tipos `Dialect` y `Transport` son públicos a propósito: permiten añadir un
dialecto o un endpoint desde fuera sin modificar el paquete.

---

## 7. Cómo lo consume Axium

Todo el proxy, con la simetría a la vista:

```ts
const decoded  = dialects.openai.decodeRequest(wireIn);        // cliente habla OpenAI
const { wire } = dialects.gemini.encodeRequest(decoded);       // provider habla Gemini
const wireOut  = await transport.send(await transport.prepare(wire));
const ir       = dialects.gemini.decodeResponse(wireOut, decoded);
const wireBack = dialects.openai.encodeResponse(ir, decoded);  // vuelta a OpenAI
```

En error, la última línea se sustituye por
`dialects.openai.encodeError(err)`, de modo que el cliente reciba el shape que su
SDK espera.

Helix emite un stream de eventos IR; convertirlo a SSE sobre la respuesta HTTP es
responsabilidad de Axium.

---

## Fuera de v1

No entran hasta que haya una necesidad concreta: `embeddings`, `batches`,
`images`, `audio`, `fine-tuning`, `helix.responses.get(id)`.

---

## Testing

Los tests usan **[llm-mock](https://github.com/axium-lab/llm-mock)**, el mock
server del equipo, desplegado y accesible sin credenciales:

```ts
new OpenAICompatibleTransport({ baseUrl: 'https://api.llm-mock.dev/openai/v1' })
```

Que encaje como un `baseUrl` cualquiera no es casualidad: es la ventaja de que el
transport sea un eje separado — un endpoint de mock es un endpoint más, y no hace
falta mockear ni el dialecto ni la clase `Helix`.

Tres niveles:

| Nivel | Contra qué | Red | Qué valida |
|---|---|---|---|
| unit | fixtures en disco | no | dialectos (funciones puras) — el grueso de la suite |
| mock | llm-mock por HTTP | sí | transports y ensamblaje |
| integration | proveedores reales | sí | se auto-salta sin credenciales |

**Pendiente:** confirmar las rutas de llm-mock para los dialectos `anthropic` y
`gemini`. El prefijo `/openai/` sugiere un endpoint por dialecto; de ello depende
poder testear los tres contra el mismo servicio.

## Decisiones abiertas

1. **`createHelix` como alias** de la clase, además de `new Helix`. Recomendación:
   solo la clase — dos caminos para lo mismo es deuda de documentación.
2. **Transports: clases, factories o ambas.** Las clases quedan coherentes con
   `new Helix`; las factories quedan más cortas en el sitio de uso.
3. **`warnings`: canal de retorno vs callback.** El retorno obliga a
   `{ wire, warnings }` en toda la API; un callback la deja limpia pero es más
   fácil de ignorar en silencio.
4. **Subpaths de export** (`@axium-lab/helix/dialects`) frente a todo por la raíz.
   Los subpaths evitan que Axium arrastre la fachada del SDK, pero fijan
   estructura de carpetas y cambiarlo después es breaking. **Pendiente de decidir
   la disposición de `src/`.**
5. **`decodeResponse` recibiendo `DecodedRequest`** es acoplamiento; sin él no se
   puede interpretar una respuesta de Gemini sin saber qué se pidió. La
   alternativa es un objeto `context` explícito.
6. **`detectDialect(wire)`** solo hace falta si Axium quiere una ruta catch-all en
   lugar de prefijos separados por dialecto.
