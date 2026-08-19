/**
 * The zero `HelixUsage`.
 *
 * Exists because the two directions disagree about absence. The dialect usage
 * mappers report "the provider sent nothing" as `undefined`, deliberately: a
 * stream the client cut before the frame carrying usage must not be logged as
 * `{0,0,0}`, which is indistinguishable from a free call. But
 * `HelixResponse.usage` is required, so the non-streaming decoders bridge the two
 * with `?? emptyUsage()`.
 *
 * A factory rather than a shared frozen constant on purpose: the decoders build
 * their result by mutation, attaching `input_tokens_details` and
 * `output_tokens_details` only when the provider sent them. Handing every caller
 * the same object would let one response's details leak into the next.
 */

import type { HelixUsage } from './response.js';

export function emptyUsage(): HelixUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
  };
}
