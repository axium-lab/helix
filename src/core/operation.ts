/**
 * What a request is asking for, and what came back.
 *
 * `decodeRequest` has two jobs: work out the operation from the path, and translate
 * the body. `DecodedOperation` is the first half. Without it the consumer would have
 * to re-parse the path to know whether it is holding a generation request or a file
 * upload.
 *
 * The path is the only place that information exists on the wire — the bodies of
 * `POST /v1/chat/completions` and `POST /v1/embeddings` are both just JSON — so
 * declaring it here is what lets Axium `switch` instead of guess.
 */

import { HelixError } from './errors.js';
import type { RequestSource } from './surface.js';
import type { HelixRequest } from './request.js';
import type { HelixResponse } from './response.js';
import type { ModelInfo } from './model.js';
import type { FileObject, FilesCreateParams } from './file.js';

/**
 * The operations, without the source attached.
 *
 * `files.get` and `files.delete` carry the same payload but are listed separately:
 * a clean one-to-one discriminator is what makes `expectOperation` below work, and
 * merging them would force callers to re-check which one they had.
 */
export type DecodedOperation =
  | {
      operation: 'responses.create';
      /**
       * Whether the client asked for a stream.
       *
       * A separate field rather than something read off `request`, because the
       * signal lives in a different place per dialect: `stream: true` in the body
       * for OpenAI and Anthropic, a distinct verb in the URI for Gemini
       * (`:streamGenerateContent`), and sometimes only an
       * `Accept: text/event-stream` header.
       */
      stream: boolean;
      request: HelixRequest;
    }
  /**
   * The three that only exist where a response is a **stored resource**.
   *
   * Named `responses.*` rather than after any provider's noun: Gemini calls the
   * resource an interaction and OpenAI calls it a response, but both expose the
   * same three verbs over an id, so the IR keeps its own vocabulary — the same
   * reason `HelixRole` has no `model` arm.
   *
   * A dialect whose surface does not store anything answers these with a
   * `server_error`, which is what both dialects' `requireGeneration` already does
   * for any operation they do not implement.
   */
  | { operation: 'responses.get'; responseId: string }
  | { operation: 'responses.cancel'; responseId: string }
  | { operation: 'responses.delete'; responseId: string }
  | { operation: 'models.list' }
  | { operation: 'models.get'; model: string }
  | { operation: 'files.create'; file: FilesCreateParams }
  | { operation: 'files.get'; fileId: string }
  | { operation: 'files.delete'; fileId: string }
  | { operation: 'files.list' };

/** The operation names, for exhaustiveness checks and logging. */
export type HelixOperationName = DecodedOperation['operation'];

/**
 * A fully decoded request: what was asked, plus where it came from.
 *
 * Modelled as an intersection so `source` is present on every arm without being
 * repeated in each one, and `switch (decoded.operation)` still narrows correctly.
 */
export type DecodedRequest = DecodedOperation & { source: RequestSource };

/**
 * A decoded response, discriminated by the operation it answers.
 *
 * The mirror of `DecodedOperation`, and it exists because `decodeResponse` cannot
 * simply return a `HelixResponse`: a model list is not one, and neither is a file
 * record. Returning a bare union without a discriminator would leave a proxy doing
 * `Array.isArray()` to work out what it was holding.
 *
 * The shape stays keyed rather than a single `result` field so each arm can name
 * its payload (`models`, `file`, `response`) and read as itself at the use site.
 */
export type DecodedResponse =
  | { operation: 'responses.create'; response: HelixResponse }
  /**
   * `get` and `cancel` both answer with the interaction itself — cancelling
   * returns the resource in its `cancelled` state, not an acknowledgement — so
   * both carry a full `HelixResponse`. `delete` answers with an empty body, and
   * takes the same `{ id, deleted }` shape as `files.delete` for the same reason:
   * the id has to come from the request, since the response does not carry it.
   */
  | { operation: 'responses.get'; response: HelixResponse }
  | { operation: 'responses.cancel'; response: HelixResponse }
  | { operation: 'responses.delete'; deleted: { id: string; deleted: true } }
  | { operation: 'models.list'; models: ModelInfo[] }
  | { operation: 'models.get'; model: ModelInfo }
  | { operation: 'files.create'; file: FileObject }
  | { operation: 'files.get'; file: FileObject }
  | { operation: 'files.list'; files: FileObject[] }
  | { operation: 'files.delete'; deleted: { id: string; deleted: true } };

/**
 * Narrows a decoded response to the operation it was expected to answer.
 *
 * For the caller who already knows what it asked for — which is every SDK call
 * site, unlike a proxy handling arbitrary requests. Without this, `models.list()`
 * would have to hand-write a `switch` over seven arms to reach one field.
 *
 * Throws rather than returning null: a dialect answering a different operation than
 * the one requested is a bug in the dialect, not a condition to handle.
 */
export function expectOperation<K extends HelixOperationName>(
  decoded: DecodedResponse,
  operation: K,
  provider = 'helix',
): Extract<DecodedResponse, { operation: K }> {
  if (decoded.operation !== operation) {
    throw new HelixError({
      category: 'server_error',
      message: `Expected a '${operation}' response but the dialect produced '${decoded.operation}'.`,
      provider,
    });
  }
  return decoded as Extract<DecodedResponse, { operation: K }>;
}
