# Bug: la superficie `gemini.interactions` traduce mal `response_format`

**Paquete:** `@axium-lab/helix` v0.2.0
**Fichero:** `src/dialects/gemini/request.interactions.ts`
**Reportado desde:** Axium (`api`), al montar la superficie de interactions en el runtime del proxy.
**Gravedad:** bloqueante. El structured output no funciona en esta superficie, y falla en silencio.

---

## TL;DR

`encodeResponseFormat` emite `response_format: { type: "json", schema }`. En la API de Google
**no existe un `type: "json"`**: `ResponseFormat` es un `oneOf` de cuatro variantes
discriminadas por un `type` declarado como `const`, y el JSON estructurado se pide con la
variante de texto — `{ type: "text", mime_type: "application/json", schema }`.

Además de mandar un discriminante inválido, se pierde `mime_type`, que es justamente el
campo que activa la salida JSON.

Hay cuatro fallos en total en la traducción de este campo, tres de ellos **sin ningún
`HelixWarning`**, lo que contradice la política declarada del paquete ("the only
unacceptable outcome is doing it silently").

La superficie `gemini.generate` está **bien** y no hay que tocarla: produce
`generationConfig.responseMimeType` + `responseSchema` correctamente. El problema es
exclusivo de interactions.

---

## La fuente de verdad: `ResponseFormat` en el OpenAPI de Google

Descargado de `https://ai.google.dev/static/api/interactions.openapi.json`
(`components.schemas.ResponseFormat`):

```json
{
  "type": "object",
  "oneOf": [
    { "$ref": "#/components/schemas/AudioResponseFormat" },
    { "$ref": "#/components/schemas/ImageResponseFormat" },
    { "$ref": "#/components/schemas/TextResponseFormat" },
    { "$ref": "#/components/schemas/VideoResponseFormat" },
    { "type": "object", "additionalProperties": true }
  ]
}
```

Y `TextResponseFormat`, que es la que nos interesa:

```json
{
  "description": "Configuration for text output format.",
  "type": "object",
  "properties": {
    "mime_type": {
      "description": "The MIME type of the text output.",
      "type": "string",
      "enum": ["application/json", "text/plain"]
    },
    "schema": {
      "description": "The JSON schema that the output should conform to. Only applicable when\nmime_type is application/json.",
      "type": "object"
    },
    "type": { "const": "text" }
  },
  "required": ["type"]
}
```

El propio ejemplo que trae la spec (`examples.text_response_format`):

```json
{
  "type": "text",
  "mime_type": "application/json",
  "schema": {
    "type": "object",
    "properties": {
      "ingredients": { "type": "array", "items": { "type": "string" } },
      "recipe_name": { "type": "string" }
    },
    "required": ["ingredients", "recipe_name"]
  }
}
```

Tres conclusiones, todas verificables en el JSON anterior:

1. Los `type` válidos son exactamente **`text`**, `audio`, `image` y `video`. Son `const`,
   no un `enum` abierto. **`json` no está.**
2. Lo que activa el JSON es **`mime_type: "application/json"`**, no el `type`.
3. `schema` solo tiene efecto acompañado de ese `mime_type` ("Only applicable when
   mime_type is application/json"), así que un `schema` sin `mime_type` es inerte incluso
   si el `type` fuese válido.

---

## Fallo 1 — el encoder emite un `type` inexistente (bloqueante)

En `encodeResponseFormat` (en el bundle publicado, `dist/esm/index.js:4771-4786`):

```js
if (format.type === "json_schema") {
  const encoded = {
    type: "json",                                  // ← no existe en la API
    schema: sanitiseSchema(format.schema, warn)    // ← y sin mime_type es inerte
  };
```

Reproducción, con un body de entrada perfectamente válido:

```jsonc
// entrada del cliente, POST /v1beta/interactions
{
  "model": "gemini-3.6-flash",
  "system_instruction": "Extract the event information from the user message.",
  "input": "Alice and Bob are going to a science fair on Friday at 6pm in Barcelona.",
  "response_format": {
    "type": "text",
    "mime_type": "application/json",
    "schema": { "type": "object", "properties": { "city": { "type": "string" } }, "required": ["city"] }
  },
  "generation_config": { "max_output_tokens": 200 }
}
```

```jsonc
// IR tras decodeRequest — CORRECTO, aquí no hay nada que arreglar
"text": { "format": { "type": "json_schema", "name": "response", "schema": { … } } }
```

```jsonc
// wire.body tras encodeRequest({ surface: 'gemini.interactions' }) — INVÁLIDO
"response_format": { "type": "json", "schema": { … } }
// warnings: []
```

El resto del body saliente es correcto y no hay que tocarlo: `input` como step
`{ "type": "user_input", … }`, `system_instruction`, y
`generation_config.max_output_tokens`. Verificado contra `UserInputStep.properties.type`
(`const: "user_input"`) y `GenerationConfig.properties` del mismo OpenAPI.

Nótese que esto rompe el round-trip **dentro del propio dialecto**: el decoder acepta la
forma buena y el encoder no la sabe reconstruir, o sea `encode(decode(x)) ≠ x` en la misma
superficie. El decoder no lo delata porque solo comprueba si existe `schema`, sin mirar el
`type`, así que se traga igual de bien la forma válida de Google y la forma inválida que
genera este encoder.

## Fallo 2 — `json_object` se descarta con una justificación falsa

Misma función:

```js
if (format.type === "json_object") {
  warn(
    "unsupported_param",
    "Interactions has no schema-less JSON mode; text.format was dropped. Supply a json_schema instead.",
    "text.format"
  );
  return void 0;
}
```

El aviso es incorrecto: `{ "type": "text", "mime_type": "application/json" }` **sin**
`schema` es exactamente el modo JSON sin schema, y la spec lo admite (`schema` es
opcional, solo `type` es `required`). Afecta a todo cliente que pida `json_object`,
incluido el que entra por OpenAI con `response_format: { "type": "json_object" }` y sale
hacia un provider Gemini.

## Fallo 3 — el decoder pierde el modo JSON cuando no hay schema (silencioso)

`decodeResponseFormat` solo mira si hay `schema`; si no lo hay, cae en la rama
`f.type === "text"` y devuelve `{ type: "text" }`, tirando el `mime_type`. Comprobado:

| `response_format` de entrada | IR resultante | warnings |
| --- | --- | --- |
| `{type:'text', mime_type:'application/json'}` | `{type:'text'}` | `[]` |
| `{type:'text', mime_type:'text/plain'}` | `{type:'text'}` | `[]` |

La primera fila debería dar `{ type: 'json_object' }`. Un cliente que pide JSON libre
recibe texto plano y no se entera: ni error, ni aviso.

## Fallo 4 — el decoder ignora los formatos array y los no-textuales (silencioso)

`response_format` está documentado como `ResponseFormat or array (ResponseFormat)`, para
salida multimodal. El decoder hace `Array.isArray(format) ? format[0] : format` y descarta
el resto sin avisar. Y una variante no textual desaparece por completo:

| `response_format` de entrada | IR resultante | warnings |
| --- | --- | --- |
| `[{type:'text',mime_type:'application/json'}, {type:'image',aspect_ratio:'16:9'}]` | `{type:'text'}` | `[]` |
| `{type:'image', aspect_ratio:'16:9'}` | `undefined` | `[]` |

El IR no expresa salida de imagen/audio/vídeo, y eso es legítimo — pero entonces toca
emitir `unsupported_param`, no tragárselo. `response_format` está en `KNOWN_FIELDS`, así
que tampoco llega a `passthrough`: se pierde del todo (confirmado, `passthrough` sale
`undefined`).

---

## Fix propuesto

Adaptar nombres e imports a lo que haya en el fuente; la forma es esta.

**Encoder** (`encodeResponseFormat` en `src/dialects/gemini/request.interactions.ts`):

```ts
function encodeResponseFormat(format, warn) {
  if (format === undefined) return undefined;

  // Structured output on this surface is the *text* variant with a JSON mime
  // type — there is no `json` variant in Google's ResponseFormat oneOf, and the
  // schema is inert without the mime type that selects it.
  if (format.type === 'json_schema') {
    const encoded = {
      type: 'text',
      mime_type: 'application/json',
      schema: sanitiseSchema(format.schema, warn),
    };
    if (format.strict !== undefined) {
      warn(
        'unsupported_param',
        'Interactions has no strict schema flag; text.format.strict was dropped.',
        'text.format.strict',
      );
    }
    return encoded;
  }

  // Schema-less JSON *is* expressible: the mime type without a schema.
  if (format.type === 'json_object') {
    return { type: 'text', mime_type: 'application/json' };
  }

  return { type: 'text' };
}
```

Sobre el último `return`: dejarlo sin `mime_type` es lo correcto — `text/plain` es el
comportamiento por defecto y añadirlo explícitamente sería inventar intención que el IR no
tiene. Solo `type` es `required`.

**Decoder** (`decodeResponseFormat`, mismo fichero). Tiene que leer `mime_type` y avisar de
lo que descarta:

```ts
function decodeResponseFormat(format, warn) {
  if (Array.isArray(format) && format.length > 1) {
    warn(
      'lossy_conversion',
      'The IR holds one output format; the additional response_format entries were dropped.',
      'response_format',
    );
  }
  const first = Array.isArray(format) ? format[0] : format;
  if (typeof first !== 'object' || first === null) return undefined;
  const f = first;

  // Non-text output has no IR representation. Say so instead of dropping it.
  if (f.type === 'audio' || f.type === 'image' || f.type === 'video') {
    warn(
      'unsupported_param',
      `Interactions '${f.type}' output has no IR equivalent; response_format was dropped.`,
      'response_format',
    );
    return undefined;
  }

  if (typeof f.schema === 'object' && f.schema !== null) {
    return {
      type: 'json_schema',
      // Asymmetry 9 again: Gemini schemas are unnamed, so a placeholder keeps
      // the IR valid.
      name: typeof f.name === 'string' ? f.name : 'response',
      schema: f.schema,
    };
  }

  // The mime type is what selects JSON, with or without a schema.
  if (f.mime_type === 'application/json') return { type: 'json_object' };
  if (f.type === 'text') return { type: 'text' };
  return undefined;
}
```

Ojo: si `decodeResponseFormat` no recibía `warn` hasta ahora, hay que pasárselo desde
`decodeInteractionsBody`. Comprobar si el decode de esa superficie tiene ya canal de
avisos; si no lo tiene, los fallos 3 y 4 se pueden arreglar sin avisos (la corrección del
`mime_type` es lo importante) y dejar los `warn` para cuando exista el canal.

---

## Invariante y tests

El invariante que faltaba, y que habría cazado el fallo 1 solo:

> Para todo `response_format` válido de la spec de Google,
> `encodeRequest(decodeRequest(body), { surface: 'gemini.interactions' }).wire.body.response_format`
> vuelve a validar contra `ResponseFormat`.

Casos concretos a fijar, en la suite de la superficie interactions:

| Entrada | IR esperado | Salida esperada |
| --- | --- | --- |
| `{type:'text', mime_type:'application/json', schema:S}` | `{type:'json_schema', name:'response', schema:S}` | `{type:'text', mime_type:'application/json', schema:S}` |
| `{type:'text', mime_type:'application/json'}` | `{type:'json_object'}` | `{type:'text', mime_type:'application/json'}` |
| `{type:'text', mime_type:'text/plain'}` | `{type:'text'}` | `{type:'text'}` |
| `{type:'text'}` | `{type:'text'}` | `{type:'text'}` |
| `{type:'image', aspect_ratio:'16:9'}` | `undefined` + `unsupported_param` | ausente |
| `[{text+json}, {image}]` | `{type:'json_object'}` + `lossy_conversion` | `{type:'text', mime_type:'application/json'}` |

Y un test de no-regresión que niegue explícitamente el string culpable, porque es un
literal que se cuela con facilidad:

```ts
expect(JSON.stringify(wire.body)).not.toContain('"type":"json"');
```

Añadir también el cruce OpenAI → Gemini interactions:
`{"response_format":{"type":"json_object"}}` de entrada debe salir como
`{type:'text', mime_type:'application/json'}`, no descartado.

---

## Qué NO hay que tocar

- **El IR.** `HelixResponseFormat` y el placeholder `name: 'response'` para schemas sin
  nombre están bien. Ese fue el primer sospechoso al depurarlo desde Axium y es correcto.
- **La superficie `gemini.generate`.** Ya emite
  `generationConfig.responseMimeType: "application/json"` + `responseSchema` bien, con un
  `lossy_conversion` inocuo por el `name` descartado. Es, de hecho, el workaround que usa
  Axium mientras esto no esté arreglado.
- **El encoder de OpenAI.** También correcto:
  `response_format.json_schema.{name,schema}`.

---

## Cómo se ha verificado

- Spec: `components.schemas.{ResponseFormat,TextResponseFormat,UserInputStep,GenerationConfig}`
  de `https://ai.google.dev/static/api/interactions.openapi.json` (descargado, 337 KB, no
  la versión recortada que devuelven los lectores de web).
- Round-trip: `geminiDialect.decodeRequest()` + `encodeRequest({surface:'gemini.interactions'})`
  ejecutado contra `@axium-lab/helix@0.2.0` instalado, imprimiendo `wire.body` y
  `warnings` de cada caso de las tablas de arriba.
- **Aviso para quien escriba los tests:** el mock `api.llm-mock.dev` **ignora
  `response_format` por completo**. Se le han mandado las dos formas (la inválida y la
  válida) con el mismo input y devuelve el mismo eco, 200 en ambos casos, sin aplicar el
  schema. Un test de integración contra el mock **no** detecta este bug. Hay que asertar
  sobre el `wire.body` que produce el encoder, que además es la clase de test que el
  paquete ya tiene por diseño (dialectos puros y síncronos, sin red).

---

## Apéndice — bug independiente encontrado en la misma sesión

No tiene que ver con `response_format`; se puede arreglar aparte.

**`HelixResponseStatus` no tiene arm `cancelled`.** Es
`'completed' | 'incomplete' | 'in_progress' | 'failed'`, así que el decode de interactions
colapsa `cancelled → failed` (`toStatus`, `dist/esm/index.js:1488`) y el encode ya no lo
puede recuperar (`fromStatus`, línea 5032).

Efecto: `POST /v1beta/interactions/{id}/cancel` a través de un proxy responde 200 con el
recurso, pero con `status: "failed"` donde Google pone `"cancelled"`. Un cliente que
compruebe `status === 'cancelled'` no reconoce su propia cancelación — y `cancel` es
precisamente una operación cuyo único resultado observable es ese campo.

Se pierde en el mismo sitio el `queued` de Google, que se mapea a `in_progress`. Ese sí es
defendible; el de `cancelled` no, porque no hay ningún otro estado que lo represente.

**Arreglo:** añadir `cancelled` a `HelixResponseStatus`. Es un cambio de tipo público, o
sea versión menor y repasar los `switch` exhaustivos que lo consumen (`fromStatus` de cada
dialecto, `toFinishReason`, el acumulador de streaming).
