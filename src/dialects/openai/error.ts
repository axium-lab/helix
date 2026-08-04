/**
 * OpenAI's error envelope ⇄ `HelixError`.
 *
 * Both directions, and both are needed:
 *
 * - **decode** — `decodeResponse` cannot return a `HelixResponse` for an HTTP 429.
 *   It throws, and this is what it throws. (Not spelled out in the `Dialect`
 *   contract, which only describes the success path; recorded here.)
 * - **encode** — a proxy that translates successes but returns foreign-shaped
 *   errors breaks client SDKs, which `catch` on concrete shapes.
 *
 * The envelope is identical on both surfaces, so one file covers them.
 */

import { HelixError } from '../../core/index.js';
import type {
  HelixErrorCategory,
  WireResponse,
} from '../../core/index.js';
import type { ErrorBody } from './wire.types.js';
import { PROVIDER } from './shared.js';

/**
 * Maps an error response to a category.
 *
 * The status is the primary signal because it is always present and always
 * meaningful. `type` and `code` only refine it, since OpenAI is inconsistent
 * there: the captured 401 fixture reports `type: "invalid_request_error"` with
 * `code: "invalid_api_key"`, so trusting `type` alone would file an auth failure
 * as a bad request.
 */
export function decodeError(res: WireResponse): HelixError {
  const body = asErrorBody(res.body);
  const code = body?.error.code ?? undefined;
  const type = body?.error.type ?? undefined;

  const category = categorise(res.status, type, code);
  const message =
    body?.error.message ?? `OpenAI request failed with status ${res.status}.`;

  const init = {
    category,
    message,
    provider: PROVIDER,
    httpStatus: res.status,
    ...(res.body !== undefined &&
      res.body !== null && { meta: res.body as Record<string, unknown> }),
  };

  // Both spellings appear in the wild depending on the endpoint and proxy.
  const requestId =
    res.headers?.['x-request-id'] ?? res.headers?.['x-requestid'];

  return new HelixError(
    requestId !== undefined ? { ...init, requestId } : init,
  );
}

function categorise(
  status: number,
  type: string | undefined,
  code: string | undefined,
): HelixErrorCategory {
  // A quota that is exhausted rather than merely throttled: same 429, opposite
  // advice, which is why they are separate categories.
  if (code === 'insufficient_quota' || type === 'insufficient_quota') {
    return 'quota_exceeded';
  }
  if (code === 'content_filter' || type === 'content_filter') {
    return 'content_filter';
  }

  switch (status) {
    case 400:
      return 'invalid_request';
    case 401:
      return 'auth_error';
    case 403:
      return 'permission_denied';
    case 404:
      return 'not_found';
    case 408:
      return 'timeout';
    case 422:
      return 'invalid_request';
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
 * The `type` string OpenAI would use for a category.
 *
 * Note `auth_error` maps to `invalid_request_error`, not to something like
 * `authentication_error`: that is genuinely what OpenAI sends for a bad key, as
 * the captured fixture shows, and the goal here is to look like OpenAI rather
 * than to be tidier than it.
 */
const OPENAI_TYPE: Record<HelixErrorCategory, string> = {
  auth_error: 'invalid_request_error',
  permission_denied: 'invalid_request_error',
  not_found: 'invalid_request_error',
  rate_limit: 'rate_limit_error',
  quota_exceeded: 'insufficient_quota',
  content_filter: 'invalid_request_error',
  invalid_request: 'invalid_request_error',
  server_error: 'server_error',
  timeout: 'server_error',
  connection_error: 'server_error',
  unknown: 'server_error',
};

/** The `code` OpenAI pairs with the type, where it uses one. */
const OPENAI_CODE: Partial<Record<HelixErrorCategory, string>> = {
  auth_error: 'invalid_api_key',
  rate_limit: 'rate_limit_exceeded',
  quota_exceeded: 'insufficient_quota',
  content_filter: 'content_filter',
};

export function encodeError(err: HelixError): WireResponse {
  const code = OPENAI_CODE[err.category];

  return {
    // Always a number, which is the property that makes it forwardable.
    status: err.httpStatus,
    headers: { 'content-type': 'application/json' },
    body: {
      error: {
        message: err.message,
        type: OPENAI_TYPE[err.category],
        param: null,
        code: code ?? null,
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
      message: error.message,
      type: typeof error.type === 'string' ? error.type : null,
      param: typeof error.param === 'string' ? error.param : null,
      code: typeof error.code === 'string' ? error.code : null,
    },
  };
}
