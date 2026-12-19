import type { IncomingMessage, ServerResponse } from 'node:http';

import { DEFAULT_MAX_BODY_BYTES } from '../config.ts';
import {
  type ErrorEnvelope,
  StationError,
  badJsonError,
  payloadTooLargeError,
  serializeHttpError,
} from '../errors/station-error.ts';
import type { SecretRedactor } from '../logger.ts';

export { type ErrorEnvelope, StationError, StationError as HttpRequestError };

/** Options for {@link readJsonBody}. */
export interface ReadJsonBodyOptions {
  readonly maxBytes?: number;
  readonly allowEmpty?: boolean;
}

const preReadBodies = new WeakMap<IncomingMessage, Buffer>();

/**
 * Caches a pre-read raw request body Buffer for `req` so downstream handlers calling
 * {@link readRawBody} or {@link readJsonBody} can safely consume it after middleware inspection.
 */
export function cacheRawBody(req: IncomingMessage, body: Buffer): void {
  preReadBodies.set(req, body);
}

/**
 * Reads an HTTP request body as a Buffer while enforcing a strict maximum byte limit.
 */
export function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const cached = preReadBodies.get(req);
  if (cached !== undefined) {
    if (cached.byteLength > maxBytes) {
      return Promise.reject(
        payloadTooLargeError(
          `Request body exceeds maximum allowed size of ${maxBytes} bytes`,
          { headers: { Connection: 'close' } },
        ),
      );
    }
    return Promise.resolve(cached);
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buffer.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        req.resume();
        reject(
          payloadTooLargeError(
            `Request body exceeds maximum allowed size of ${maxBytes} bytes`,
            { headers: { Connection: 'close' } },
          ),
        );
        return;
      }
      chunks.push(buffer);
    };

    const onEnd = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

/**
 * Reads and parses a JSON request body with size enforcement and standardized 400/413 errors.
 */
export async function readJsonBody(
  req: IncomingMessage,
  options: ReadJsonBodyOptions = {},
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BODY_BYTES;
  const allowEmpty = options.allowEmpty ?? true;
  const rawBuffer = await readRawBody(req, maxBytes);
  const rawText = rawBuffer.toString('utf8').trim();

  if (rawText.length === 0) {
    if (allowEmpty) {
      return undefined;
    }
    throw badJsonError('Request body must not be empty');
  }

  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw badJsonError('Request body must be valid JSON');
  }
}

/**
 * Serializes a JSON response with explicit UTF-8 Content-Type and Content-Length headers.
 */
export function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.byteLength,
    ...extraHeaders,
  };
  res.writeHead(statusCode, headers);
  res.end(body);
}

/**
 * Serializes any thrown error via {@link serializeHttpError} and writes the standardized
 * OpenAI-compatible JSON error envelope to the HTTP response.
 */
export function sendStationError(
  res: ServerResponse,
  error: unknown,
  redactor?: SecretRedactor,
): void {
  const serialized = serializeHttpError(error, redactor);
  sendJson(res, serialized.statusCode, serialized.envelope, serialized.headers);
}

function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

/**
 * Parses and normalizes the request pathname from a raw HTTP request URL.
 */
export function parsePathname(rawUrl: string | undefined): string {
  const parsed = new URL(rawUrl ?? '/', 'http://127.0.0.1');
  return normalizePathname(parsed.pathname);
}

/**
 * Matches a concrete pathname against a route pattern supporting `:param` segments.
 * Returns extracted parameter values on match, or `null` when the pattern does not match.
 */
export function matchRoutePath(
  pattern: string,
  pathname: string,
): Readonly<Record<string, string>> | null {
  const normalizedPattern = normalizePathname(pattern);
  const normalizedPath = normalizePathname(pathname);

  if (normalizedPattern === '/' && normalizedPath === '/') {
    return {};
  }

  const patternSegments = normalizedPattern.split('/').filter((segment) => segment.length > 0);
  const pathSegments = normalizedPath.split('/').filter((segment) => segment.length > 0);
  const hasTrailingWildcard = patternSegments[patternSegments.length - 1] === '*';

  if (hasTrailingWildcard) {
    const prefixLength = patternSegments.length - 1;
    if (pathSegments.length < patternSegments.length) {
      return null;
    }

    const params: Record<string, string> = {};
    for (let index = 0; index < prefixLength; index += 1) {
      const patternSegment = patternSegments[index];
      const pathSegment = pathSegments[index];
      if (patternSegment === undefined || pathSegment === undefined) {
        return null;
      }
      if (patternSegment.startsWith(':')) {
        const paramName = patternSegment.slice(1);
        try {
          params[paramName] = decodeURIComponent(pathSegment);
        } catch {
          return null;
        }
        continue;
      }
      if (patternSegment !== pathSegment) {
        return null;
      }
    }

    params['*'] = pathSegments.slice(prefixLength).join('/');
    return params;
  }

  if (patternSegments.length !== pathSegments.length) {
    return null;
  }

  const params: Record<string, string> = {};
  for (let index = 0; index < patternSegments.length; index += 1) {
    const patternSegment = patternSegments[index];
    const pathSegment = pathSegments[index];
    if (patternSegment === undefined || pathSegment === undefined) {
      return null;
    }

    if (patternSegment.startsWith(':')) {
      const paramName = patternSegment.slice(1);
      try {
        params[paramName] = decodeURIComponent(pathSegment);
      } catch {
        return null;
      }
      continue;
    }

    if (patternSegment !== pathSegment) {
      return null;
    }
  }

  return params;
}
