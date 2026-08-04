/**
 * What a request is actually asking for.
 *
 * `decodeRequest` has two jobs: work out the operation from the path, and
 * translate the body. This type is the first half. Without it the consumer would
 * have to re-parse the path itself to know whether it is holding a generation
 * request or a file upload.
 *
 * The path is the only place that information exists on the wire — the body of
 * `POST /v1/chat/completions` and `POST /v1/embeddings` are both just JSON — so
 * declaring it here is what lets Axium `switch` instead of guess.
 */

import type { RequestSource } from './surface.js';
import type { HelixRequest } from './request.js';

/**
 * The operations, without the source attached.
 *
 * Only the surface needed to translate text generation is modelled. `files.*`
 * lands with `file.ts` in the resources phase; adding arms to this union then is
 * additive for producers but breaking for any exhaustive `switch`, which is
 * acceptable pre-1.0 and noted in the CHANGELOG.
 */
export type DecodedOperation =
  | {
      operation: 'responses.create';
      /**
       * Whether the client asked for a stream.
       *
       * A separate field rather than something read off `request`, because the
       * signal lives in a different place per dialect: `stream: true` in the body
       * for OpenAI and Anthropic, but a distinct verb in the URI for Gemini
       * (`:streamGenerateContent`), and sometimes only an
       * `Accept: text/event-stream` header.
       */
      stream: boolean;
      request: HelixRequest;
    }
  | { operation: 'models.list' }
  | { operation: 'models.get'; model: string };

/** The operation names, for exhaustiveness checks and logging. */
export type HelixOperationName = DecodedOperation['operation'];

/**
 * A fully decoded request: what was asked, plus where it came from.
 *
 * Modelled as an intersection so `source` is present on every arm without being
 * repeated in each one, and `switch (decoded.operation)` still narrows correctly.
 *
 * `source` is what makes a reply readable by the client that sent the request —
 * see `surface.ts`.
 */
export type DecodedRequest = DecodedOperation & { source: RequestSource };
