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
  /** `POST /v1beta/models/{model}:generateContent` */
  | 'gemini.generate'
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
