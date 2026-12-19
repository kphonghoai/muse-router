import crypto from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';

import {
  idempotencyConflictError,
  serializeHttpError,
  validationError,
} from '../../errors/station-error.ts';
import type { SecretRedactor } from '../../logger.ts';
import { containsControlCharacters } from '../../pool/cookie-parser.ts';
import type {
  IdempotencyPersistedHeaders,
  IdempotencyStore,
} from '../../storage/idempotency-store.ts';
import { cacheRawBody, readRawBody, sendJson } from '../http-utils.ts';
import { isV1Path } from './auth-middleware.ts';

/** HTTP header name indicating that a response was replayed from the idempotency store. */
export const IDEMPOTENCY_REPLAYED_HEADER = 'Idempotency-Replayed';

const MUTATING_METHODS = new Set<string>(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Returns `true` when `(method, pathname)` is a mutating `/v1/*` route eligible for idempotency. */
export function isIdempotentV1Candidate(method: string, pathname: string): boolean {
  return isV1Path(pathname) && MUTATING_METHODS.has(method.toUpperCase());
}

/**
 * Extracts and validates the case-insensitive `Idempotency-Key` request header.
 * Returns `null` when the header is absent, or throws HTTP `422` when present but blank/unsafe.
 */
export function extractIdempotencyKey(headers: IncomingHttpHeaders): string | null {
  const raw = headers['idempotency-key'];
  if (raw === undefined) {
    return null;
  }
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) {
    return null;
  }
  if (containsControlCharacters(value)) {
    throw validationError('Header "Idempotency-Key" contains forbidden control characters', {
      param: 'Idempotency-Key',
    });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw validationError('Header "Idempotency-Key" must not be empty', {
      param: 'Idempotency-Key',
    });
  }
  return trimmed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (isPlainRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeJsonValue(value[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Computes a deterministic SHA-256 hex fingerprint over `(method, path, canonicalized request body)`.
 * JSON bodies are canonicalized by sorting object keys recursively; non-JSON/empty bodies are hashed raw.
 */
export function computeRequestFingerprint(
  method: string,
  requestPath: string,
  rawBody: Buffer,
): string {
  const normalizedMethod = method.toUpperCase();
  let canonicalBody: string;

  const trimmedText = rawBody.toString('utf8').trim();
  if (trimmedText.length === 0) {
    canonicalBody = '';
  } else {
    try {
      const parsed: unknown = JSON.parse(trimmedText);
      canonicalBody = JSON.stringify(canonicalizeJsonValue(parsed));
    } catch {
      canonicalBody = `raw:${rawBody.toString('base64')}`;
    }
  }

  return crypto
    .createHash('sha256')
    .update(`${normalizedMethod}\n${requestPath}\n${canonicalBody}`, 'utf8')
    .digest('hex');
}

function normalizeHeaderString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number') {
    return String(value);
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => (typeof item === 'string' ? item.trim() : String(item)))
      .filter((item) => item.length > 0);
    return parts.length > 0 ? parts.join(', ') : undefined;
  }
  return undefined;
}

/**
 * Filters a response header map down strictly to `Content-Type` and `X-Request-Id`
 * per FR-9.2 before persisting in `storage/idempotency.json`.
 */
export function filterPersistedIdempotencyHeaders(
  headers: Readonly<Record<string, unknown>>,
): IdempotencyPersistedHeaders {
  let contentType: string | undefined;
  let requestId: string | undefined;

  for (const [name, value] of Object.entries(headers)) {
    const lowered = name.toLowerCase();
    if (lowered === 'content-type') {
      contentType = normalizeHeaderString(value);
    } else if (lowered === 'x-request-id') {
      requestId = normalizeHeaderString(value);
    }
  }

  return {
    ...(contentType !== undefined ? { 'Content-Type': contentType } : {}),
    ...(requestId !== undefined ? { 'X-Request-Id': requestId } : {}),
  };
}

/** Returns `true` when an HTTP status code is eligible for idempotency caching (not 429 and < 500). */
export function isCacheableIdempotencyStatus(statusCode: number): boolean {
  return statusCode !== 429 && statusCode < 500;
}

interface CapturedResponse {
  statusCode: number;
  readonly headers: Map<string, { name: string; value: number | string | string[] }>;
  readonly chunks: Buffer[];
  ended: boolean;
}

function createBufferingResponseProxy(realRes: ServerResponse): {
  readonly proxy: ServerResponse;
  readonly captured: CapturedResponse;
  flush(): void;
} {
  const captured: CapturedResponse = {
    statusCode: 200,
    headers: new Map<string, { name: string; value: number | string | string[] }>(),
    chunks: [],
    ended: false,
  };

  const setCapturedHeader = (name: string, value: number | string | readonly string[]): void => {
    const normalized: number | string | string[] =
      typeof value === 'string' || typeof value === 'number' ? value : Array.from(value);
    captured.headers.set(name.toLowerCase(), { name, value: normalized });
  };

  const appendChunk = (chunk: unknown, encoding?: BufferEncoding): void => {
    if (chunk === undefined || chunk === null) {
      return;
    }
    if (Buffer.isBuffer(chunk)) {
      captured.chunks.push(chunk);
    } else if (typeof chunk === 'string') {
      captured.chunks.push(Buffer.from(chunk, encoding ?? 'utf8'));
    } else if (chunk instanceof Uint8Array) {
      captured.chunks.push(Buffer.from(chunk));
    }
  };

  const proxy = new Proxy(realRes, {
    get(target, prop, receiver): unknown {
      if (prop === 'statusCode') {
        return captured.statusCode;
      }
      if (prop === 'headersSent') {
        return captured.ended;
      }
      if (prop === 'setHeader') {
        return (name: string, value: number | string | readonly string[]): ServerResponse => {
          setCapturedHeader(name, value);
          return proxy;
        };
      }
      if (prop === 'getHeader') {
        return (name: string): number | string | readonly string[] | undefined =>
          captured.headers.get(name.toLowerCase())?.value;
      }
      if (prop === 'getHeaders') {
        return (): OutgoingHttpHeaders => {
          const out: OutgoingHttpHeaders = {};
          for (const [key, entry] of captured.headers.entries()) {
            out[key] = entry.value;
          }
          return out;
        };
      }
      if (prop === 'removeHeader') {
        return (name: string): void => {
          captured.headers.delete(name.toLowerCase());
        };
      }
      if (prop === 'writeHead') {
        return (
          statusCode: number,
          statusMessageOrHeaders?: string | OutgoingHttpHeaders | readonly string[],
          maybeHeaders?: OutgoingHttpHeaders | readonly string[],
        ): ServerResponse => {
          captured.statusCode = statusCode;
          const headersArg =
            typeof statusMessageOrHeaders === 'string' ? maybeHeaders : statusMessageOrHeaders;
          if (headersArg !== undefined && !Array.isArray(headersArg)) {
            for (const [key, value] of Object.entries(headersArg)) {
              if (
                typeof value === 'string' ||
                typeof value === 'number' ||
                Array.isArray(value)
              ) {
                setCapturedHeader(key, value);
              }
            }
          }
          return proxy;
        };
      }
      if (prop === 'write') {
        return (
          chunk: unknown,
          encodingOrCb?: BufferEncoding | ((error?: Error | null) => void),
          cb?: (error?: Error | null) => void,
        ): boolean => {
          const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
          appendChunk(chunk, encoding);
          const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
          if (callback !== undefined) {
            callback(null);
          }
          return true;
        };
      }
      if (prop === 'end') {
        return (
          chunkOrCb?: unknown,
          encodingOrCb?: BufferEncoding | (() => void),
          cb?: () => void,
        ): ServerResponse => {
          if (typeof chunkOrCb === 'function') {
            captured.ended = true;
            chunkOrCb();
            return proxy;
          }
          const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
          appendChunk(chunkOrCb, encoding);
          captured.ended = true;
          const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
          if (callback !== undefined) {
            callback();
          }
          return proxy;
        };
      }

      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, prop, value, receiver): boolean {
      if (prop === 'statusCode' && typeof value === 'number') {
        captured.statusCode = value;
        return true;
      }
      return Reflect.set(target, prop, value, receiver);
    },
  });

  const flush = (): void => {
    const body = Buffer.concat(captured.chunks);
    const outHeaders: OutgoingHttpHeaders = {};
    for (const entry of captured.headers.values()) {
      outHeaders[entry.name] = entry.value;
    }
    realRes.writeHead(captured.statusCode, outHeaders);
    realRes.end(body);
  };

  return { proxy, captured, flush };
}

/** Execution parameters accepted by {@link executeWithIdempotency}. */
export interface ExecuteWithIdempotencyOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly requestPath: string;
  readonly apiKeyId: string;
  readonly maxBodyBytes: number;
  readonly store: IdempotencyStore;
  readonly redactor: SecretRedactor;
  readonly execute: (targetRes: ServerResponse) => Promise<void> | void;
}

/**
 * Executes a mutating `/v1/*` route handler with FR-9.2 `Idempotency-Key` enforcement:
 * - No header: runs handler directly without touching the store.
 * - First seen key: writes `in_progress` BEFORE execution, buffers the response,
 *   persists terminal responses (except `429` and `>= 500`, which release the key),
 *   and flushes the wire response only after atomic persistence completes.
 * - Reused key + matching fingerprint: replays cached response with `Idempotency-Replayed: true`.
 * - Reused key + `in_progress` or conflicting fingerprint: throws HTTP `409` `idempotency_conflict`.
 */
export async function executeWithIdempotency(
  options: ExecuteWithIdempotencyOptions,
): Promise<void> {
  const idempotencyKey = extractIdempotencyKey(options.req.headers);
  if (idempotencyKey === null) {
    await options.execute(options.res);
    return;
  }

  const rawBody = await readRawBody(options.req, options.maxBodyBytes);
  cacheRawBody(options.req, rawBody);
  const fingerprint = computeRequestFingerprint(options.method, options.requestPath, rawBody);

  const decision = await options.store.begin(options.apiKeyId, idempotencyKey, fingerprint);
  if (decision.kind === 'conflict') {
    const message =
      decision.reason === 'in_progress'
        ? 'A request with this Idempotency-Key is already in progress'
        : 'Idempotency-Key was already used with a different request method, path, or body';
    throw idempotencyConflictError(message, { param: 'Idempotency-Key' });
  }

  if (decision.kind === 'replay') {
    const bodyBuffer = Buffer.from(decision.record.body, 'utf8');
    const replayHeaders: Record<string, string | number> = {
      'Content-Type':
        decision.record.headers['Content-Type'] ?? 'application/json; charset=utf-8',
      'Content-Length': bodyBuffer.byteLength,
      [IDEMPOTENCY_REPLAYED_HEADER]: 'true',
      ...(decision.record.headers['X-Request-Id'] !== undefined
        ? { 'X-Request-Id': decision.record.headers['X-Request-Id'] }
        : {}),
    };
    options.res.writeHead(decision.record.statusCode, replayHeaders);
    options.res.end(bodyBuffer);
    return;
  }

  const { proxy, captured, flush } = createBufferingResponseProxy(options.res);

  try {
    await options.execute(proxy);
  } catch (error: unknown) {
    const serialized = serializeHttpError(error, options.redactor);
    if (!isCacheableIdempotencyStatus(serialized.statusCode)) {
      await options.store.release(options.apiKeyId, idempotencyKey);
      throw error;
    }

    const bodyText = JSON.stringify(serialized.envelope);
    const persistedHeaders = filterPersistedIdempotencyHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      ...serialized.headers,
    });
    await options.store.complete(options.apiKeyId, idempotencyKey, {
      statusCode: serialized.statusCode,
      headers: persistedHeaders,
      body: bodyText,
    });
    sendJson(options.res, serialized.statusCode, serialized.envelope, serialized.headers);
    return;
  }

  const statusCode = captured.statusCode;
  if (!isCacheableIdempotencyStatus(statusCode)) {
    await options.store.release(options.apiKeyId, idempotencyKey);
    flush();
    return;
  }

  const headerMap: Record<string, unknown> = {};
  for (const entry of captured.headers.values()) {
    headerMap[entry.name] = entry.value;
  }
  const persistedHeaders = filterPersistedIdempotencyHeaders(headerMap);
  const bodyText = Buffer.concat(captured.chunks).toString('utf8');

  await options.store.complete(options.apiKeyId, idempotencyKey, {
    statusCode,
    headers: persistedHeaders,
    body: bodyText,
  });
  flush();
}
