import { expectOperation } from '../../src/core/index.js';
import type { DecodedResponse, HelixResponse } from '../../src/core/index.js';

/**
 * Unwraps a generation response from a `DecodedResponse`.
 *
 * Tests are in the same position as the SDK: they know which operation they asked
 * for, so they narrow rather than switching over every arm. Throws if the dialect
 * answered a different operation, which would be a bug in the dialect.
 */
export function generation(decoded: DecodedResponse): HelixResponse {
  return expectOperation(decoded, 'responses.create').response;
}
