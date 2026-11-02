/**
 * Anthropic's error envelope ⇄ `HelixError`.
 *
 * ```json
 * { "type": "error",
 *   "error": { "type": "authentication_error", "message": "invalid x-api-key" },
 *   "request_id": "req_…" }
 * ```
 *
 * The status is the primary signal and `error.type` refines it, which matters in
 * two places this wire is unlike the others: **529 `overloaded_error`**, a retry
 * case OpenAI and Gemini do not have, and the **spend-cap 429**, which carries
 * `rate_limit_error` like a throttle but comes with no `retry-after` and fails
 * until next month — the opposite advice, hence `quota_exceeded`.
 */

import { HelixError } from '../../core/index.js';
import type { HelixErrorCategory, WireResponse } from '../../core/index.js';
import type { ErrorBody } from './wire.types.js';
import { PROVIDER, record, str } from './shared.js';

export function decodeError(res: WireResponse): HelixError {
  const body = asErrorBody(res.body);
  const type = body?.error.type;
  const code = str(body?.error.details?.error_code);

  const init = {
    category: categorise(res.status, type, code),
    message: body?.error.message ?? `Anthropic request failed with status ${res.status}.`,
    provider: PROVIDER,
    httpStatus: res.status,
    ...(res.body !== undefined &&
      res.body !== null && { meta: res.body as Record<string, unknown> }),
  };

  // In the body on an error, and on every response as a header.
  const requestId = body?.request_id ?? res.headers?.['request-id'];

  return new HelixError(requestId !== undefined ? { ...init, requestId } : init);
}

function categorise(
  status: number,
  type: string | undefined,
  code: string,
): HelixErrorCategory {
  if (code === 'enforced_spend_limit_reached') return 'quota_exceeded';
  if (type === 'billing_error') return 'quota_exceeded';
  if (type === 'overloaded_error') return 'server_error';

  switch (status) {
    case 400:
    case 409:
    case 413:
    case 422:
      return 'invalid_request';
    case 401:
      return 'auth_error';
    case 402:
      return 'quota_exceeded';
    case 403:
      return 'permission_denied';
    case 404:
      return 'not_found';
    case 408:
    case 504:
      return 'timeout';
    case 429:
      return 'rate_limit';
    default:
      break;
  }
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'invalid_request';
  return 'unknown';
}

/**
 * The `type` Anthropic would use for a category. `quota_exceeded` goes out as
 * `rate_limit_error` because that is what the spend cap really sends; the 429
 * status comes along from `httpStatus`.
 */
const ANTHROPIC_TYPE: Record<HelixErrorCategory, string> = {
  auth_error: 'authentication_error',
  permission_denied: 'permission_error',
  not_found: 'not_found_error',
  rate_limit: 'rate_limit_error',
  quota_exceeded: 'rate_limit_error',
  content_filter: 'invalid_request_error',
  invalid_request: 'invalid_request_error',
  server_error: 'api_error',
  timeout: 'timeout_error',
  connection_error: 'api_error',
  unknown: 'api_error',
};

export function encodeError(err: HelixError): WireResponse {
  return {
    status: err.httpStatus,
    headers: { 'content-type': 'application/json' },
    body: {
      type: 'error',
      error: { type: ANTHROPIC_TYPE[err.category], message: err.message },
      ...(err.requestId !== undefined && { request_id: err.requestId }),
    } satisfies ErrorBody,
  };
}

function asErrorBody(body: unknown): ErrorBody | null {
  const outer = record(body);
  const error = record(outer?.error);
  if (!outer || !error || typeof error.message !== 'string') return null;

  const details = record(error.details);
  return {
    type: 'error',
    error: {
      type: str(error.type),
      message: error.message,
      ...(details !== null && { details }),
    },
    ...(typeof outer.request_id === 'string' && { request_id: outer.request_id }),
  };
}
