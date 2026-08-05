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
   * Has a files API — directly or emulated. Vertex AI has none of its own and
   * fronts Google Cloud Storage instead, which still reports `true`, because from
   * the caller's side `files.create` works.
   */
  files: boolean;
  /** Can enumerate models. Azure can, but through a different endpoint. */
  models: boolean;
  /** Accepts tool/function definitions. */
  tools: boolean;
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
};
