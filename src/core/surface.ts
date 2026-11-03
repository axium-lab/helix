/**
 * Which dialect a request came from, and which of that dialect's API surfaces it
 * arrived on.
 *
 * Why this exists: a dialect is not always one wire format. OpenAI serves both
 * `/v1/chat/completions` and `/v1/responses`, with different request and
 * response shapes for the same operation. When a client comes in on
 * `chat/completions`, it must be answered with a `chat.completion` object — not
 * a `response` object — or its SDK will not recognise the reply.
 *
 * The IR deliberately does not record which shape produced it (that is the
 * point of a pivot format), so the surface has to travel alongside it. That is
 * what `RequestSource` carries.
 */

/** The wire formats Helix speaks. One per dialect module. */
export type DialectName = 'openai' | 'anthropic' | 'gemini';

/**
 * A specific request shape within a dialect.
 *
 * Named `<dialect>.<surface>` so the dialect is readable from the value alone.
 *
 * The `(string & {})` arm keeps the union open: `Dialect` is public API so third
 * parties can add their own, and this preserves autocompletion for the known
 * values while still accepting unknown ones.
 */
export type WireSurface =
  /** `POST /v1/chat/completions` — what virtually every client uses today. */
  | 'openai.chat'
  /** `POST /v1/responses` — OpenAI's newer surface. */
  | 'openai.responses'
  /** `POST /v1/messages` */
  | 'anthropic.messages'
  /**
   * `POST /v1/models/{model}:rawPredict` (`:streamRawPredict` when streaming) —
   * the Messages API as Claude on Vertex AI serves it.
   *
   * A surface rather than a transport, because the **body** differs: `model`
   * leaves it for the URL, `anthropic_version` enters it in place of the header,
   * and streaming is a verb rather than a flag. Same response, same events.
   * Opt-in through `EncodeOptions.surface`; the default stays `anthropic.messages`.
   */
  | 'anthropic.vertex'
  /** `POST /v1beta/models/{model}:generateContent` — Gemini's original surface. */
  | 'gemini.generate'
  /**
   * `POST /v1beta/interactions` — Gemini's Interactions API, which Google
   * recommends for new work.
   *
   * Not a renaming of `gemini.generate`: the conversation is a flat list of
   * `Step`s rather than role-tagged `Content`s, tool calls and their results are
   * steps of their own instead of parts inside a message, and the interaction is
   * a **stored resource** with an id that can be fetched, cancelled and deleted.
   */
  | 'gemini.interactions'
  | (string & {});

/**
 * Where a decoded request came from.
 *
 * Set by `decodeRequest` and carried through translation untouched. On the way
 * back, `encodeResponse` reads it to pick the matching response shape.
 *
 * Note the asymmetry this resolves: translating OpenAI → Gemini, the Gemini
 * dialect picks its *own* surface when encoding the outbound request and ignores
 * this field entirely. It only matters to whichever dialect writes the reply to
 * the original client.
 */
export interface RequestSource {
  dialect: DialectName;
  surface: WireSurface;
}
