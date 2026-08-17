/**
 * What an endpoint can actually do.
 *
 * Data, not a call: readable without spending a request, which is the point.
 * It lets a proxy answer "this provider does not support files" immediately
 * instead of forwarding a request that will fail upstream.
 *
 * These describe the **endpoint**, not the model. Whether `gemini-3.6-flash`
 * supports tools is a model question and belongs to `models.get`; whether the
 * *endpoint* implements a files API at all is this.
 */
export interface Capabilities {
  /** Can serve incremental responses. */
  streaming: boolean;
  /**
   * Has a files API — directly or emulated.
   *
   * Gemini Enterprise is the case that makes "or emulated" matter: it has no
   * Files API of its own and fronts Google Cloud Storage instead. Configure a
   * bucket and it reports `true`, because from the caller's side `files.create`
   * works and returns a usable id; leave the bucket out and it reports `false`,
   * because then it genuinely does not.
   */
  files: boolean;
  /** Can enumerate models. Azure can, but through a different endpoint. */
  models: boolean;
  /** Accepts tool/function definitions. */
  tools: boolean;
  /**
   * Keeps responses as fetchable resources, so `responses.get`, `.cancel` and
   * `.delete` work and `store` / `background` / `previous_response_id` mean
   * something.
   *
   * True when the endpoint serves **at least one** surface that stores, which is
   * the useful question for a caller deciding whether to reach for these calls
   * at all. Google AI Studio qualifies through Interactions even though its
   * `generateContent` surface answers and forgets; whether a given request took
   * the stateful path is settled by the surface, not here.
   */
  responseState: boolean;
}

/**
 * The common case: a full-featured endpoint.
 *
 * Exported so a transport can state only its exceptions
 * (`{ ...FULL_CAPABILITIES, files: false }`), which keeps the interesting part of
 * each transport visible instead of buried in four repeated booleans.
 */
export const FULL_CAPABILITIES: Capabilities = {
  streaming: true,
  files: true,
  models: true,
  tools: true,
  responseState: true,
};
