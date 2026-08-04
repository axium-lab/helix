# Helix — refactor

> **Rama `refactor`.** Reescritura desde cero. La v0.1 completa está congelada en
> [`old_code/`](./old_code) como referencia y no se compila ni se testea.
> `main` sigue intacto con la v0.1 funcionando.

Helix es **un único paquete npm**, sin servidor y sin proceso propio. Se importa.
El proyecto padre, **Axium**, es quien expone HTTP.

## Qué se está construyendo

Helix cubre dos casos de uso desde el mismo motor:

1. **Traducción entre dialectos** — convertir una petición en formato
   OpenAI/Anthropic/Gemini al formato de cualquier otro provider, y la respuesta
   de vuelta. Todos contra todos. Helix expone las funciones; **Axium** las monta
   sobre rutas HTTP para que un cliente solo tenga que cambiar su `baseURL`.
2. **SDK agnóstico** — una fachada que recibe provider + datos agnósticos y
   normaliza además recursos que LangChain no cubre: `models`, `files`.

## El principio de diseño

**Los dos casos son el mismo motor recorrido en direcciones opuestas.** Cada
dialecto es un módulo con cuatro funciones:

| función | traducción (inbound, la usa Axium) | SDK (outbound) |
|---|---|---|
| `decodeRequest` wire→IR | ✅ | — |
| `encodeRequest` IR→wire | — | ✅ |
| `decodeResponse` wire→IR | — | ✅ |
| `encodeResponse` IR→wire | ✅ | — |

Con IR central son **N+M** transformadores en lugar de N×M: añadir un dialecto
habilita todas sus combinaciones. La v0.1 ya tenía implementadas
`encodeRequest` + `decodeResponse` para 4 providers.

**Consecuencia de que el HTTP viva en Axium:** las cuatro funciones son API
pública, no detalle interno. Axium importa los dialectos para traducir en sus
rutas, así que el contrato de `dialects` es tan público como el de la fachada del
SDK, y romperlo es un breaking change.

## Carencias de la v0.1 que motivan el refactor

1. **IR demasiado pobre.** `ResponsesCreateParams` tenía 6 campos. Traducir
   descartando `tools`, `top_p`, `seed`, `stop` o `n` pierde parámetros del
   cliente en silencio. El IR debe ser **superset del wire**, no una
   simplificación ergonómica.
2. **Sin streaming.** `stream: false` hardcoded. Es lo difícil de verdad: los
   `content_block_delta` de Anthropic, los chunks de OpenAI y los de Gemini
   difieren en granularidad y orden. Hace falta un **IR de eventos**, no solo de
   respuestas finales. Diseñarlo primero: contamina todo lo demás. Helix expone
   un stream de eventos IR; convertirlo a SSE es responsabilidad de Axium.
3. **Sin tool calling.** `OutputItem = OutputMessage` y nada más.
4. **Ejes confundidos.** `HelixProviderKind` mezclaba tres cosas distintas.
   `azure` = dialecto OpenAI + auth propia + URL propia. `gemini-enterprise` =
   dialecto Gemini + service account + GCS. El eje real es
   **(dialecto de wire) × (transporte/auth) × (endpoint)**. Con bedrock,
   vertex-anthropic, groq y openrouter esto explota combinatoriamente.
5. **`metadata` con tipo cerrado.** `Partial<Record<HelixProviderKind, unknown>>`
   obligaba al tipo público a conocer la lista de providers. Debe ser
   `{ provider: string; raw: unknown }`.
6. **Dependencia de SDKs de terceros.** `openai` y `@google/genai` están bien
   para un SDK, pero traducir con fidelidad exige controlar el wire y reenviar
   campos desconocidos tal cual. Objetivo: `fetch` crudo.

## Tensión a resolver a conciencia

Un IR superset-del-wire degrada la ergonomía del SDK. La salida es **dos tipos,
no uno**: IR interno verboso + capa ergonómica encima. Forzar un único tipo que
sirva de contrato público bonito *y* de IR de alta fidelidad estropea uno de los
dos casos de uso — normalmente la traducción, vía campos que desaparecen sin
avisar.


## Alcance

**Tres dialectos**, cada uno en ambas direcciones — esto es lo que habilita todas
las combinaciones de traducción:

| Dialecto | Estado en la v0.1 |
|---|---|
| `openai` | outbound hecho, inbound no |
| `gemini` | outbound hecho, inbound no |
| **`anthropic`** | **no existía — nuevo en el refactor** |

Anthropic es soporte de primera clase, no un añadido posterior: es el tercer
dialecto y su papel es **demostrar que el diseño admite un formato nuevo sin
tocar `core/`**. Un IR validado solo contra dos formatos no está validado.

**Endpoints** (transports), sobre esos tres dialectos:

| Transport | Habla dialecto |
|---|---|
| `openai` | `openai` |
| `azure` | `openai` |
| `openai-compatible` (groq, ollama, openrouter…) | `openai` |
| `gemini` | `gemini` |
| `vertex` | `gemini` |
| `anthropic` | `anthropic` |

Pendiente de decidir si Anthropic vía Bedrock y vía Vertex entran en v1: son
transports nuevos sobre el dialecto `anthropic`, no dialectos nuevos.

## Orden de trabajo

1. **IR ampliado** (params completos, tool calling, eventos de streaming) — es la
   decisión irreversible.
2. Separar los ejes dialecto/transporte y montar `transports/`.
3. Cerrar los dialectos en ambas direcciones (`decodeRequest` + `encodeResponse`),
   que es lo que desbloquea a Axium.

## Mocking y tests

Los tests van contra **[llm-mock](https://github.com/axium-lab/llm-mock)**, el
mock server del equipo, ya desplegado y accesible sin credenciales:

```
https://api.llm-mock.dev/openai/v1
```

Encaja directamente como `baseUrl` de un transport, así que la suite corre sin
claves y sin coste:

```ts
new OpenAICompatibleTransport({ baseUrl: 'https://api.llm-mock.dev/openai/v1' })
```

El prefijo `/openai/` sugiere un endpoint por dialecto; **confirmar las rutas de
`anthropic` y `gemini`** antes de escribir la suite, porque de eso depende poder
testear los tres dialectos contra el mismo servicio.

Tres niveles, como en la v0.1:

- **unit** — dialectos contra fixtures en disco. Sin red. Es donde vive el grueso
  de los tests, porque los dialectos son funciones puras.
- **mock** — contra llm-mock por HTTP real. Valida transports y el ensamblaje.
- **integration** — contra proveedores reales, se auto-salta si faltan las
  credenciales.

## Por qué `old_code/` no se borra

Contiene conocimiento tácito ya pagado contra APIs reales, más 8 ADRs en
[`old_code/docs/adr/`](./old_code/docs/adr):

- Azure lista deployments con `api-version=2023-03-15-preview` **hardcoded**: las
  versiones nuevas dan 404 en ese endpoint aunque valgan para inferencia (ADR-0004).
- Gemini Files tiene retención fija de 48 h; `purpose` y `expires_after` se ignoran.
- Vertex AI no tiene Files API — va por Google Cloud Storage con `bucketUri`.
- Mapeo de 11 categorías de error con fallbacks de `httpStatus` (502 connection,
  504 timeout, 500 resto) para poder reenviarlo a un cliente (ADR-0006).
- Suite de tests contra [llm-mock](https://github.com/axium-lab/llm-mock) que
  corre sin credenciales y sin coste.

Consultar sin salir de la rama:

```bash
git show main:src/internal/providers/azure/azure.models.ts
```

> `old_code/` se llevó también el `.gitignore`, el `package.json` y los configs de
> build/test. La raíz necesita los suyos al arrancar el paquete nuevo.
