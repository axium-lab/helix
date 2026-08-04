/**
 * Google's error envelope ⇄ `HelixError`.
 *
 * Richer than OpenAI's, and more misleading if read naively. The captured
 * fixture for an invalid API key is:
 *
 * ```json
 * { "error": { "code": 400, "message": "API key not valid…",
 *              "status": "INVALID_ARGUMENT",
 *              "details": [{ "@type": "…ErrorInfo", "reason": "API_KEY_INVALID" }] } }
 * ```
 *
 * An authentication failure reported as **HTTP 400 INVALID_ARGUMENT**. Classifying
 * on status or code alone would tell the caller to fix its request when what it
 * actually needs is to fix its credentials. The `reason` inside `details` is the
 * only field that says so — which is why this file reads all three.
 */

import { HelixError } from '../../core/index.js';
import type { HelixErrorCategory, WireResponse } from '../../core/index.js';
import type { ErrorBody } from './wire.types.js';
import { PROVIDER } from './shared.js';

/** Google's canonical gRPC status names, as they appear over REST. */
const STATUS_CATEGORY: Record<string, HelixErrorCategory> = {
  INVALID_ARGUMENT: 'invalid_request',
  FAILED_PRECONDITION: 'invalid_request',
  OUT_OF_RANGE: 'invalid_request',
  UNAUTHENTICATED: 'auth_error',
  PERMISSION_DENIED: 'permission_denied',
  NOT_FOUND: 'not_found',
  ALREADY_EXISTS: 'invalid_request',
  RESOURCE_EXHAUSTED: 'rate_limit',
  ABORTED: 'server_error',
  CANCELLED: 'server_error',
  DATA_LOSS: 'server_error',
  UNKNOWN: 'unknown',
  INTERNAL: 'server_error',
  UNAVAILABLE: 'server_error',
  DEADLINE_EXCEEDED: 'timeout',
  UNIMPLEMENTED: 'not_found',
};

/**
 * `reason` values from an `ErrorInfo` detail that contradict the status.
 *
 * These win, because they are more specific than the transport-level status —
 * and in the API-key case, more truthful.
 */
const REASON_CATEGORY: Record<string, HelixErrorCategory> = {
  API_KEY_INVALID: 'auth_error',
  API_KEY_SERVICE_BLOCKED: 'permission_denied',
  API_KEY_HTTP_REFERRER_BLOCKED: 'permission_denied',
  API_KEY_IP_ADDRESS_BLOCKED: 'permission_denied',
  ACCESS_TOKEN_EXPIRED: 'auth_error',
  SERVICE_DISABLED: 'permission_denied',
  BILLING_DISABLED: 'quota_exceeded',
  RATE_LIMIT_EXCEEDED: 'rate_limit',
  RESOURCE_EXHAUSTED: 'rate_limit',
};

export function decodeError(res: WireResponse): HelixError {
  const body = asErrorBody(res.body);
  const details = body?.error.details ?? [];

  const status = body?.error.status;
  const reason = findReason(details);
  const category = categorise(res.status, status, reason, details);

  const message =
    body?.error.message ?? `Gemini request failed with status ${res.status}.`;

  // Prefer the HTTP status; the body's `code` mirrors it but can be absent.
  const httpStatus = res.status || body?.error.code || 500;

  return new HelixError({
    category,
    message,
    provider: PROVIDER,
    httpStatus,
    ...(res.body !== undefined &&
      res.body !== null && { meta: res.body as Record<string, unknown> }),
  });
}

function categorise(
  httpStatus: number,
  status: string | undefined,
  reason: string | undefined,
  details: Record<string, unknown>[],
): HelixErrorCategory {
  // Most specific first: a reason that contradicts the status is the truth.
  if (reason !== undefined && REASON_CATEGORY[reason] !== undefined) {
    return REASON_CATEGORY[reason];
  }

  if (status === 'RESOURCE_EXHAUSTED') {
    return isRetryable(details) ? 'rate_limit' : 'quota_exceeded';
  }
  if (status !== undefined && STATUS_CATEGORY[status] !== undefined) {
    return STATUS_CATEGORY[status];
  }

  if (httpStatus === 401) return 'auth_error';
  if (httpStatus === 403) return 'permission_denied';
  if (httpStatus === 404) return 'not_found';
  if (httpStatus === 429) return 'rate_limit';
  if (httpStatus >= 500) return 'server_error';
  if (httpStatus >= 400) return 'invalid_request';
  return 'unknown';
}

/**
 * Distinguishes throttling from an exhausted quota — both `RESOURCE_EXHAUSTED`.
 *
 * A `RetryInfo` detail means Google is telling us when to try again, so it is a
 * rate limit. A `QuotaFailure` with no retry advice means the quota is spent, and
 * retrying will not help. Same status, opposite `retryable`.
 */
function isRetryable(details: Record<string, unknown>[]): boolean {
  return details.some((d) => String(d['@type'] ?? '').endsWith('RetryInfo'));
}

function findReason(details: Record<string, unknown>[]): string | undefined {
  for (const detail of details) {
    if (
      String(detail['@type'] ?? '').endsWith('ErrorInfo') &&
      typeof detail.reason === 'string'
    ) {
      return detail.reason;
    }
  }
  return undefined;
}

/** The status name Gemini would use for a category. */
const CATEGORY_STATUS: Record<HelixErrorCategory, string> = {
  auth_error: 'UNAUTHENTICATED',
  permission_denied: 'PERMISSION_DENIED',
  not_found: 'NOT_FOUND',
  rate_limit: 'RESOURCE_EXHAUSTED',
  quota_exceeded: 'RESOURCE_EXHAUSTED',
  content_filter: 'INVALID_ARGUMENT',
  invalid_request: 'INVALID_ARGUMENT',
  server_error: 'INTERNAL',
  timeout: 'DEADLINE_EXCEEDED',
  connection_error: 'UNAVAILABLE',
  unknown: 'UNKNOWN',
};

export function encodeError(err: HelixError): WireResponse {
  return {
    status: err.httpStatus,
    headers: { 'content-type': 'application/json' },
    body: {
      error: {
        // Google repeats the HTTP status inside the body.
        code: err.httpStatus,
        message: err.message,
        status: CATEGORY_STATUS[err.category],
      },
    } satisfies ErrorBody,
  };
}

function asErrorBody(body: unknown): ErrorBody | null {
  if (typeof body !== 'object' || body === null) return null;
  const outer = body as Record<string, unknown>;
  if (typeof outer.error !== 'object' || outer.error === null) return null;

  const error = outer.error as Record<string, unknown>;
  if (typeof error.message !== 'string') return null;

  return {
    error: {
      code: typeof error.code === 'number' ? error.code : 0,
      message: error.message,
      ...(typeof error.status === 'string' && { status: error.status }),
      ...(Array.isArray(error.details) && {
        details: error.details.filter(
          (d): d is Record<string, unknown> =>
            typeof d === 'object' && d !== null,
        ),
      }),
    },
  };
}
