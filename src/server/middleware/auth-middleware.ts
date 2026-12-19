import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';

import type { ApiKeyPublicRecord, ApiKeyService } from '../../auth/api-key-service.ts';
import {
  authenticationRequiredError,
  forbiddenError,
  invalidApiKeyError,
} from '../../errors/station-error.ts';

const LOOPBACK_HOST_PATTERN = /^(127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/i;
const STATE_CHANGING_METHODS = new Set<string>(['POST', 'PATCH', 'PUT', 'DELETE']);
const ALLOWED_SEC_FETCH_SITES = new Set<string>(['same-origin', 'none']);

/** Returns `true` when `pathname` falls under the `/v1/*` OpenAI-compatible API surface. */
export function isV1Path(pathname: string): boolean {
  return pathname === '/v1' || pathname.startsWith('/v1/');
}

/** Returns `true` when `pathname` falls under the `/admin/api/*` local operator surface. */
export function isAdminApiPath(pathname: string): boolean {
  return pathname === '/admin/api' || pathname.startsWith('/admin/api/');
}

function getSingleHeaderValue(
  headers: IncomingHttpHeaders,
  name: string,
): string | undefined {
  const raw = headers[name];
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return raw;
}

function normalizeHostForComparison(hostValue: string): string {
  const lowered = hostValue.trim().toLowerCase();
  return lowered.endsWith(':80') ? lowered.slice(0, -3) : lowered;
}

/**
 * Validates that an HTTP `Host` header strictly targets `127.0.0.1` or `localhost`
 * (optionally with a valid port `1`–`65535`). Throws HTTP `403` otherwise.
 */
export function validateLoopbackHostHeader(hostHeader: string | undefined): string {
  if (typeof hostHeader !== 'string') {
    throw forbiddenError('Host header must be 127.0.0.1 or localhost');
  }

  const trimmed = hostHeader.trim();
  const match = LOOPBACK_HOST_PATTERN.exec(trimmed);
  if (match === null) {
    throw forbiddenError('Host header must be 127.0.0.1 or localhost');
  }

  const portPart = match[2];
  if (portPart !== undefined) {
    const portNumber = Number.parseInt(portPart, 10);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      throw forbiddenError('Host header must be 127.0.0.1 or localhost');
    }
  }

  return trimmed;
}

/**
 * Enforces same-origin protection on state-changing admin requests (`POST`, `PATCH`, `PUT`, `DELETE`).
 * Rejects requests with cross-origin `Origin` or `Sec-Fetch-Site` headers with HTTP `403`.
 */
export function validateAdminOriginHeaders(
  method: string,
  validatedHost: string,
  headers: IncomingHttpHeaders,
): void {
  if (!STATE_CHANGING_METHODS.has(method.toUpperCase())) {
    return;
  }

  const secFetchSite = getSingleHeaderValue(headers, 'sec-fetch-site');
  if (secFetchSite !== undefined && secFetchSite.trim().length > 0) {
    const normalizedSite = secFetchSite.trim().toLowerCase();
    if (!ALLOWED_SEC_FETCH_SITES.has(normalizedSite)) {
      throw forbiddenError('Cross-origin admin requests are forbidden');
    }
  }

  const origin = getSingleHeaderValue(headers, 'origin');
  if (origin !== undefined && origin.trim().length > 0) {
    const trimmedOrigin = origin.trim();
    if (trimmedOrigin.toLowerCase() === 'null') {
      throw forbiddenError('Cross-origin admin requests are forbidden');
    }

    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(trimmedOrigin);
    } catch {
      throw forbiddenError('Cross-origin admin requests are forbidden');
    }

    if (
      parsedOrigin.protocol !== 'http:' ||
      normalizeHostForComparison(parsedOrigin.host) !== normalizeHostForComparison(validatedHost)
    ) {
      throw forbiddenError('Cross-origin admin requests are forbidden');
    }
  }
}

/**
 * Authenticates an incoming `/v1/*` request via `Authorization: Bearer m2a_...`.
 * Throws standardized HTTP `401` {@link StationError} on missing, malformed, unknown, or revoked keys.
 */
export async function authenticateV1Request(
  req: IncomingMessage,
  apiKeyService: ApiKeyService,
): Promise<ApiKeyPublicRecord> {
  const authHeader = getSingleHeaderValue(req.headers, 'authorization');
  if (authHeader === undefined || authHeader.trim().length === 0) {
    throw authenticationRequiredError('Missing Authorization header');
  }

  const trimmed = authHeader.trim();
  const bearerMatch = /^Bearer\s+(\S+)$/i.exec(trimmed);
  const rawToken = bearerMatch?.[1];
  if (rawToken === undefined || rawToken.length === 0) {
    throw authenticationRequiredError('Authorization header must use Bearer token format');
  }

  const verifiedRecord = await apiKeyService.verifyKey(rawToken);
  if (verifiedRecord === null) {
    throw invalidApiKeyError('Invalid or revoked API key');
  }

  return verifiedRecord;
}
