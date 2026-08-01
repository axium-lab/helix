import type { APIError } from 'openai';

import {
  HelixError,
  type HelixErrorCategory,
} from '../../../core/errors/helix-error.js';
import { mapSdkError } from '../_shared/openai-sdk-error.mapper.js';

const PROVIDER = 'azure' as const;

/*  
 Cuando el SDK hace el request contra Azure, la respuesta siempre viene con x-ms-request-id — lo pone el servicio Azure OpenAI en cada respuesta, sin
  excepción.
  1. x-ms-request-id — header estándar de Azure REST API                                                                                                    
  2. apim-request-id — header de Azure API Management (APIM) Es el gateway más común para clientes de Azure, aunque no es universal 
  (ej: Azure OpenAI Service no lo incluye en errores de autenticación).
  3. x-request-id — fallback al default del SDK de OpenAI (err.requestID)   
*/
export function mapAzureError(err: unknown): HelixError {
  return mapSdkError(err, {
    provider: PROVIDER,
    buildMeta: buildAzureMeta,
    detectResponsibleAIViolation: isResponsibleAIViolation,
    buildRequestId: (err) =>
      err.headers?.get('x-ms-request-id') ??
      err.headers?.get('apim-request-id') ??
      err.requestID ??
      undefined,
  });
}

function buildAzureMeta(err: APIError): Record<string, unknown> | undefined {
  if (err.error === undefined) return undefined;
  return {
    ...(typeof err.error === 'object'
      ? err.error
      : { message: String(err.error) }),
  };
}

// Azure señaliza el filtrado de contenido de dos maneras según el punto en el
// que se dispare la política: `code: "content_filter"` en la raíz del error, o
// `innererror.code: "ResponsibleAIPolicyViolation"` cuando viene de Responsible
// AI. Sin la segunda rama, esos 400 se clasifican como invalid_request.
function isResponsibleAIViolation(
  err: APIError,
  code: string | undefined,
): boolean {
  if (code === 'content_filter') return true;

  const body = err.error;
  if (body === null || typeof body !== 'object') return false;

  const innererror = (body as { innererror?: unknown }).innererror;
  if (innererror === null || typeof innererror !== 'object') return false;

  return (
    (innererror as { code?: unknown }).code === 'ResponsibleAIPolicyViolation'
  );
}

// ---------------------------------------------------------------------------
// Raw fetch path helpers (Azure data-plane /openai/deployments listing).
// These do NOT go through the openai SDK, so they cannot share mapSdkError.
// ---------------------------------------------------------------------------

export function azureFetchHttpError(args: {
  status: number;
  operation: string;
  message: string;
  body?: unknown;
  requestId?: string;
}): HelixError {
  const meta: Record<string, unknown> = { operation: args.operation };
  if (args.body !== undefined) meta.body = args.body;
  return new HelixError({
    category: categorizeAzureHttpStatus(args.status),
    provider: PROVIDER,
    message: args.message,
    httpStatus: args.status,
    requestId: args.requestId,
    meta,
  });
}

export function azureFetchNetworkError(args: {
  operation: string;
  message: string;
  cause: unknown;
}): HelixError {
  return new HelixError({
    category: 'connection_error',
    provider: PROVIDER,
    message: args.message,
    meta: { operation: args.operation },
    cause: args.cause,
  });
}

// De momento solo lo utiliza azure en el fetch para el model list
// si en el futurio lo utiliza por ejemplo google se moverá a shared
function categorizeAzureHttpStatus(status: number): HelixErrorCategory {
  if (status === 401) return 'auth_error';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'invalid_request';
  return 'unknown';
}
