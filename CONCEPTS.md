# Helix — conceptos

> Documento para **entender** el diseño. Para consultar firmas y tipos exactos,
> ver [`API.md`](./API.md).

Todo el paquete son cuatro piezas:

> Un **traductor** (dialect), un **mensajero** (transport), un **idioma común**
> (core) y un **recepcionista** (`Helix`) que junta traductor y mensajero para que
> el consumidor no piense en ninguno.

Lo demás son detalles de esas cuatro.

---

## 1. CORE — el idioma común

**Qué es:** el vocabulario en el que Helix piensa internamente. No hace nada y no
tiene métodos: son solo formas de datos. Es el «castellano neutro» al que todos
los proveedores traducen.

Se le llama **IR** (*Intermediate Representation*, representación intermedia), el
término de compiladores para un formato pivote. Su razón de ser: traducir entre 5
formatos sin pivote exige 20 traductores (cada uno con cada otro); con pivote
exigen 10, porque cada formato solo aprende a ir al centro y a volver. Es lo que
convierte el problema en **N+M** en lugar de **N×M**.

### Las tres formas principales

- **`HelixRequest`** — una petición ya normalizada: qué modelo, qué mensajes, qué
  temperatura, qué herramientas. Da igual si vino de OpenAI o de Gemini: aquí ya
  son todas iguales.
- **`HelixResponse`** — una respuesta normalizada: el texto, por qué paró, cuántos
  tokens gastó, y el payload original crudo por si acaso.
- **`HelixEvent`** — un trocito de respuesta cuando llega en streaming. Un
  `HelixResponse` es el resultado final; un `HelixEvent` es una migaja del camino.

### Lo único con comportamiento

- **`HelixError`** — la clase de error. Todos los fallos de todos los proveedores
  acaban siendo uno de estos, con una `category` (`rate_limit`, `auth_error`…) y
  un `httpStatus` que siempre es un número, para poder reenviarlo tal cual.
- **`isHelixError(err)`** — dice si un error capturado es de Helix. Se usa en el
  `catch`.

### Las dos reglas del IR

1. **Es la decisión irreversible.** Todo lo demás cuelga de estos tipos;
   cambiarlos después toca todos los dialectos y todos los consumidores.
2. **Es superset del wire, no una simplificación.** Si el pivote no puede expresar
   algo que un formato sí (por ejemplo `logprobs`), ese algo se pierde para
   siempre al pasar por el centro, aunque origen y destino lo soportaran. La
   ergonomía se resuelve en la clase `Helix`, no recortando el IR.

---

## 2. DIALECTS — los traductores

**Qué es:** un dialecto sabe hablar **un** formato (el de OpenAI, el de Anthropic,
el de Gemini) y traducirlo al idioma común, en ambas direcciones.

**Regla que lo define:** un dialecto **nunca toca la red**. No sabe URLs, no sabe
API keys. Recibe un texto y devuelve otro texto. Es una función pura, y por eso se
testea con ficheros de ejemplo, en milisegundos y sin credenciales.

Son tres, con paridad completa y ninguno de segunda: `dialects.openai`,
`dialects.anthropic` y `dialects.gemini`. Anthropic no existía en la v0.1 y entra
como soporte de primera clase en el refactor.

### Sus métodos

**`decodeRequest(peticiónHTTP)` → operación reconocida**

Recibe una petición HTTP cruda (verbo, ruta, body, query) y la entiende. Dos
trabajos a la vez:

1. Averigua **qué le están pidiendo** mirando la ruta:
   `/v1/chat/completions` es «genera texto», `/v1/files` es «sube fichero»,
   `/v1/models` es «lista modelos».
2. Convierte el body al idioma común.

Sirve para **entrar**: es la puerta por la que Axium recibe la petición de un
cliente.

**`encodeRequest(operación)` → peticiónHTTP**

El inverso exacto. Recibe una operación en idioma común y construye la petición
HTTP que ese proveedor entiende: verbo, ruta, body y query.

Sirve para **salir** hacia el proveedor. Aquí es donde Gemini decide meter el
modelo en la URL y OpenAI en el body.

**`decodeResponse(respuestaHTTP, operación)` → `HelixResponse`**

Recibe lo que contestó el proveedor y lo traduce al idioma común. Necesita también
la operación original porque a menudo no se puede interpretar una respuesta sin
saber qué se preguntó.

Sirve para **entender lo que llegó de vuelta**.

**`encodeResponse(respuestaHelix, operación)` → respuestaHTTP**

El inverso. Coge una respuesta en idioma común y la escribe en el formato de ese
proveedor.

Sirve para **devolverle al cliente algo que su SDK reconozca**. Es la última línea
del proxy.

**`encodeError(error)` → respuestaHTTP**

Igual que el anterior pero para fallos: convierte un `HelixError` en el formato de
error que ese dialecto usa.

Sirve para que **el `catch` del cliente siga funcionando**. Sin esto se traducen
bien las respuestas correctas y se rompen las malas.

**`decodeStream(trozos)` → flujo de `HelixEvent`**

Recibe los trozos que van llegando por la conexión abierta y los convierte en
eventos del idioma común, uno a uno, a medida que llegan.

**`encodeStream(eventos)` → trozos**

El inverso: coge eventos del idioma común y los escribe en el formato de streaming
de ese proveedor.

### La simetría, en una frase

Cuatro métodos, dos direcciones. **`decode*` traduce hacia el idioma común,
`encode*` traduce desde el idioma común.** `*Request` es lo que va, `*Response` lo
que vuelve.

---

## 3. TRANSPORTS — los mensajeros

**Qué es:** un transport sabe **dónde** está un proveedor y **cómo** identificarse
ante él. Lleva el sobre; no lee la carta.

**Regla que lo define:** un transport no entiende de formatos. No sabe si dentro
va OpenAI o Gemini. Solo añade la dirección y las llaves, y ejecuta la llamada.

Esta separación arregla el error de diseño de la v0.1: **Azure no es un formato
distinto, es una dirección distinta**. Habla el mismo idioma que OpenAI, pero vive
en otra URL y se autentica de otra forma. Lo mismo con Vertex respecto a Gemini.

Son: `OpenAITransport`, `AzureTransport`, `GeminiTransport`, `VertexTransport`,
`AnthropicTransport` y `OpenAICompatibleTransport` (Groq, Ollama, OpenRouter…).

### Sus métodos

**`prepare(peticiónHTTP)` → peticiónHTTP**

Coge la petición que fabricó el dialecto y la completa con lo que le falta para
poder viajar: la URL base, la cabecera de autenticación, la `api-version` si el
proveedor la pide, el token si hay que renovarlo.

Sirve para convertir una petición «genérica» en una petición dirigida a un
endpoint concreto.

**`send(peticiónHTTP)` → respuestaHTTP**

Hace la llamada y devuelve lo que contestó el servidor. Aquí, y solo aquí, hay red.

**`sendStream(peticiónHTTP)` → trozos**

Igual, pero deja la conexión abierta y va devolviendo los trozos a medida que
llegan.

### Sus dos propiedades

- **`dialect`** — dice qué idioma habla este endpoint. `AzureTransport` responde
  `'openai'`. Es la pieza que conecta las dos categorías: indica qué traductor
  emparejar con este mensajero.
- **`capabilities`** — dice qué sabe hacer este endpoint (¿soporta ficheros?
  ¿streaming?). Es un dato, no una llamada: se consulta sin gastar red.

---

## 4. HELIX — el recepcionista

**Qué es:** la clase que se usa al escribir una aplicación normal, sin querer
saber nada de lo anterior. Junta un traductor y un mensajero y ofrece métodos
cómodos.

```ts
const helix = new Helix({ transport });
```

**Qué hace por dentro, siempre lo mismo:** traduce la petición con
`encodeRequest`, la completa con `prepare`, la envía con `send`, y traduce la
respuesta con `decodeResponse`. Si algo falla, lo convierte en `HelixError`.
Cuatro pasos, escondidos.

### `helix.responses` — generar texto

- **`create(params)`** — envía la petición y espera. Devuelve la respuesta
  completa. Es la llamada del 90 % de los casos.
- **`stream(params)`** — envía la petición y devuelve los trozos a medida que
  llegan, para recorrerlos con `for await`.

### `helix.files` — ficheros

- **`create({ file })`** — sube un fichero y devuelve su ficha con un `id`. Ese
  `id` es lo que luego se menciona en una petición para que el modelo lo lea.
- **`get(id)`** — consulta la ficha de un fichero ya subido (nombre, tamaño,
  estado).
- **`list()`** — lista los ficheros subidos.
- **`delete(id)`** — lo borra.

### `helix.models` — modelos

- **`list()`** — devuelve los modelos disponibles en ese proveedor, normalizados.
- **`get(id)`** — devuelve la información de uno concreto.

### `helix.test` — comprobación

- **`connection()`** — comprueba si las credenciales y la URL funcionan. Devuelve
  `true` o `false` y **nunca lanza**, para poder usarlo en un health check.

### Sus propiedades

- **`transport`** — el mensajero que se le pasó, accesible.
- **`capabilities`** — atajo a las capacidades del transport, sin gastar red.

---

## Cómo encajan: los dos recorridos

**Cuando se programa una aplicación (SDK):** solo interviene el recepcionista.

```
app → Helix → [traductor: encodeRequest] → [mensajero: prepare + send]
                                                     ↓
app ← Helix ← [traductor: decodeResponse] ←──────────┘
```

**Cuando Axium hace de proxy:** no hay recepcionista, y aparecen los dos métodos
que el SDK nunca usa.

```
cliente (formato OpenAI)
   → dialects.openai.decodeRequest     ← único sitio donde se usa
       → IR
   → dialects.gemini.encodeRequest
       → mensajero: prepare + send
   → dialects.gemini.decodeResponse
       → IR
   → dialects.openai.encodeResponse    ← único sitio donde se usa
cliente recibe formato OpenAI
```

El traductor de Gemini nunca se enteró de que existía OpenAI. Ese es todo el
diseño.

---

## Resumen en una tabla

| Pieza | Sabe de | No sabe de | Toca red |
|---|---|---|---|
| **core** | formas de datos | todo lo demás | no |
| **dialects** | formatos de wire | URLs, credenciales, otros dialectos | **no** |
| **transports** | URLs, credenciales | formatos de wire | **sí** |
| **Helix** | juntar los dos | — | vía transport |
