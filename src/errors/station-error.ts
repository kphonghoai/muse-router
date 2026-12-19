import { SecretRedactor } from '../logger.ts';

/** Supported HTTP status codes produced by Muse Station's shared error surface. */
export type StationHttpStatus =
  | 400
  | 401
  | 402
  | 403
  | 404
  | 405
  | 409
  | 413
  | 422
  | 429
  | 500
  | 502
  | 503;

/** Classified upstream and diagnostic error codes per FR-9. */
export type ClassifiedUpstreamErrorCode =
  | 'agent_no_media'
  | 'upstream_policy_block'
  | 'upstream_integrity_check_failed'
  | 'session_expired'
  | 'region_blocked'
  | 'vm_suspended'
  | 'vm_unreachable_after_wake';

/** Complete union of machine-readable Muse Station error codes. */
export type StationErrorCode =
  | 'authentication_required'
  | 'invalid_api_key'
  | 'insufficient_credits'
  | 'forbidden'
  | 'not_found'
  | 'method_not_allowed'
  | 'idempotency_conflict'
  | 'payload_too_large'
  | 'validation_error'
  | 'rate_limited'
  | 'internal_error'
  | 'pool_exhausted'
  | ClassifiedUpstreamErrorCode;

/** OpenAI-compatible high-level error categories used in the shared error envelope. */
export type StationErrorType =
  | 'authentication_error'
  | 'billing_error'
  | 'permission_error'
  | 'invalid_request_error'
  | 'conflict_error'
  | 'rate_limit_error'
  | 'upstream_error'
  | 'server_error'
  | 'service_unavailable_error';

/** Standard OpenAI-compatible JSON error envelope returned by Muse Station. */
export interface ErrorEnvelope {
  readonly error: {
    readonly message: string;
    readonly type: string;
    readonly code: string;
    readonly param: string | null;
  };
}

/** Normative HTTP status, error type, and default message for a {@link StationErrorCode}. */
export interface StationErrorSpec {
  readonly statusCode: StationHttpStatus;
  readonly type: StationErrorType;
  readonly defaultMessage: string;
}

/**
 * Normative mapping of every {@link StationErrorCode} to its HTTP status, OpenAI error type,
 * and default actionable message per FR-1 and FR-9.
 */
export const STATION_ERROR_CATALOG: Readonly<Record<StationErrorCode, StationErrorSpec>> = {
  authentication_required: {
    statusCode: 401,
    type: 'authentication_error',
    defaultMessage: 'Authentication required',
  },
  invalid_api_key: {
    statusCode: 401,
    type: 'authentication_error',
    defaultMessage: 'Invalid or revoked API key',
  },
  insufficient_credits: {
    statusCode: 402,
    type: 'billing_error',
    defaultMessage: 'Account or upstream has insufficient credits',
  },
  forbidden: {
    statusCode: 403,
    type: 'permission_error',
    defaultMessage: 'Access forbidden',
  },
  not_found: {
    statusCode: 404,
    type: 'invalid_request_error',
    defaultMessage: 'Resource not found',
  },
  method_not_allowed: {
    statusCode: 405,
    type: 'invalid_request_error',
    defaultMessage: 'Method not allowed',
  },
  idempotency_conflict: {
    statusCode: 409,
    type: 'conflict_error',
    defaultMessage: 'Idempotency-Key conflict',
  },
  payload_too_large: {
    statusCode: 413,
    type: 'invalid_request_error',
    defaultMessage: 'Request body exceeds maximum allowed size',
  },
  validation_error: {
    statusCode: 422,
    type: 'invalid_request_error',
    defaultMessage: 'Request validation failed',
  },
  region_blocked: {
    statusCode: 422,
    type: 'upstream_error',
    defaultMessage: 'Upstream request is region-blocked; attach a proxy and retry',
  },
  rate_limited: {
    statusCode: 429,
    type: 'rate_limit_error',
    defaultMessage: 'Rate limit exceeded',
  },
  internal_error: {
    statusCode: 500,
    type: 'server_error',
    defaultMessage: 'Internal server error',
  },
  agent_no_media: {
    statusCode: 502,
    type: 'upstream_error',
    defaultMessage: 'Upstream agent returned no media',
  },
  upstream_policy_block: {
    statusCode: 502,
    type: 'upstream_error',
    defaultMessage: 'Upstream request was blocked by policy',
  },
  upstream_integrity_check_failed: {
    statusCode: 502,
    type: 'upstream_error',
    defaultMessage: 'Upstream integrity check failed',
  },
  session_expired: {
    statusCode: 502,
    type: 'upstream_error',
    defaultMessage: 'Upstream account session expired',
  },
  vm_suspended: {
    statusCode: 502,
    type: 'upstream_error',
    defaultMessage: 'Upstream microVM is suspended and requires wake',
  },
  vm_unreachable_after_wake: {
    statusCode: 502,
    type: 'upstream_error',
    defaultMessage: 'Upstream microVM remained unreachable after wake attempt',
  },
  pool_exhausted: {
    statusCode: 503,
    type: 'service_unavailable_error',
    defaultMessage: 'No eligible healthy enabled accounts available in pool',
  },
};

/** Direct lookup table mapping every {@link StationErrorCode} to its normative HTTP status code. */
export const STATION_ERROR_STATUS_MAP: Readonly<Record<StationErrorCode, StationHttpStatus>> = {
  authentication_required: STATION_ERROR_CATALOG.authentication_required.statusCode,
  invalid_api_key: STATION_ERROR_CATALOG.invalid_api_key.statusCode,
  insufficient_credits: STATION_ERROR_CATALOG.insufficient_credits.statusCode,
  forbidden: STATION_ERROR_CATALOG.forbidden.statusCode,
  not_found: STATION_ERROR_CATALOG.not_found.statusCode,
  method_not_allowed: STATION_ERROR_CATALOG.method_not_allowed.statusCode,
  idempotency_conflict: STATION_ERROR_CATALOG.idempotency_conflict.statusCode,
  payload_too_large: STATION_ERROR_CATALOG.payload_too_large.statusCode,
  validation_error: STATION_ERROR_CATALOG.validation_error.statusCode,
  region_blocked: STATION_ERROR_CATALOG.region_blocked.statusCode,
  rate_limited: STATION_ERROR_CATALOG.rate_limited.statusCode,
  internal_error: STATION_ERROR_CATALOG.internal_error.statusCode,
  agent_no_media: STATION_ERROR_CATALOG.agent_no_media.statusCode,
  upstream_policy_block: STATION_ERROR_CATALOG.upstream_policy_block.statusCode,
  upstream_integrity_check_failed:
    STATION_ERROR_CATALOG.upstream_integrity_check_failed.statusCode,
  session_expired: STATION_ERROR_CATALOG.session_expired.statusCode,
  vm_suspended: STATION_ERROR_CATALOG.vm_suspended.statusCode,
  vm_unreachable_after_wake: STATION_ERROR_CATALOG.vm_unreachable_after_wake.statusCode,
  pool_exhausted: STATION_ERROR_CATALOG.pool_exhausted.statusCode,
};

const CLASSIFIED_UPSTREAM_CODES = new Set<string>([
  'agent_no_media',
  'upstream_policy_block',
  'upstream_integrity_check_failed',
  'session_expired',
  'region_blocked',
  'vm_suspended',
  'vm_unreachable_after_wake',
]);

const DEFAULT_REDACTOR = new SecretRedactor();

/** Construction options accepted by {@link StationError} and its factory helpers. */
export interface StationErrorOptions {
  readonly statusCode?: StationHttpStatus;
  readonly errorType?: StationErrorType;
  readonly param?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cause?: unknown;
}

/** Safe HTTP representation returned by {@link serializeHttpError}. */
export interface SerializedHttpError {
  readonly statusCode: StationHttpStatus;
  readonly headers?: Readonly<Record<string, string>>;
  readonly envelope: ErrorEnvelope;
}

/**
 * Typed domain and HTTP error for Muse Station.
 * Maps deterministically into the shared OpenAI-compatible error envelope and
 * guarantees `session_expired` is never surfaced as a client `401`.
 */
export class StationError extends Error {
  readonly statusCode: StationHttpStatus;
  readonly errorType: StationErrorType;
  readonly errorCode: StationErrorCode;
  readonly param: string | null;
  readonly headers: Readonly<Record<string, string>> | undefined;

  constructor(
    code: StationErrorCode,
    message?: string,
    options: StationErrorOptions = {},
  ) {
    const spec = STATION_ERROR_CATALOG[code];
    const resolvedMessage =
      message !== undefined && message.trim().length > 0 ? message : spec.defaultMessage;
    super(resolvedMessage, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'StationError';
    this.errorCode = code;
    this.errorType = options.errorType ?? spec.type;
    // Normative invariant: upstream session_expired MUST always surface as 502, never client 401.
    this.statusCode = code === 'session_expired' ? 502 : (options.statusCode ?? spec.statusCode);
    this.param = options.param ?? null;
    this.headers = options.headers !== undefined ? { ...options.headers } : undefined;
  }

  /** Serializes this error into a redacted OpenAI-compatible {@link ErrorEnvelope}. */
  toEnvelope(redactor: SecretRedactor = DEFAULT_REDACTOR): ErrorEnvelope {
    const safeMessage = redactor.redactString(this.message);
    const safeParam = this.param === null ? null : redactor.redactString(this.param);
    return {
      error: {
        message: safeMessage,
        type: this.errorType,
        code: this.errorCode,
        param: safeParam,
      },
    };
  }
}

/** Type guard returning `true` when `value` is a {@link StationError}. */
export function isStationError(value: unknown): value is StationError {
  return value instanceof StationError;
}

/** Type guard returning `true` when `code` is one of the 5 classified upstream error codes. */
export function isClassifiedUpstreamErrorCode(code: string): code is ClassifiedUpstreamErrorCode {
  return CLASSIFIED_UPSTREAM_CODES.has(code);
}

/**
 * Serializes any thrown error into a safe HTTP status, optional headers, and OpenAI-compatible
 * {@link ErrorEnvelope}. Unexpected non-`StationError` failures are normalized to a generic
 * HTTP `500` `internal_error` envelope with zero stack-trace or secret leakage.
 */
export function serializeHttpError(
  error: unknown,
  redactor: SecretRedactor = DEFAULT_REDACTOR,
): SerializedHttpError {
  if (error instanceof StationError) {
    return {
      statusCode: error.statusCode,
      ...(error.headers !== undefined ? { headers: error.headers } : {}),
      envelope: error.toEnvelope(redactor),
    };
  }

  return {
    statusCode: 500,
    envelope: {
      error: {
        message: STATION_ERROR_CATALOG.internal_error.defaultMessage,
        type: STATION_ERROR_CATALOG.internal_error.type,
        code: 'internal_error',
        param: null,
      },
    },
  };
}

/** Creates an HTTP `401` `authentication_required` error with `WWW-Authenticate: Bearer`. */
export function authenticationRequiredError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('authentication_required', message, {
    ...options,
    headers: { 'WWW-Authenticate': 'Bearer', ...options.headers },
  });
}

/** Creates an HTTP `401` `invalid_api_key` error with `WWW-Authenticate: Bearer`. */
export function invalidApiKeyError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('invalid_api_key', message, {
    ...options,
    headers: { 'WWW-Authenticate': 'Bearer', ...options.headers },
  });
}

/** Creates an HTTP `402` `insufficient_credits` error. */
export function insufficientCreditsError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('insufficient_credits', message, options);
}

/** Creates an HTTP `403` `forbidden` error. */
export function forbiddenError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('forbidden', message, options);
}

/** Creates an HTTP `404` `not_found` error. */
export function notFoundError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('not_found', message, options);
}

/** Creates an HTTP `405` `method_not_allowed` error with an optional sorted `Allow` header. */
export function methodNotAllowedError(
  message?: string,
  allowedMethods?: readonly string[],
  options: StationErrorOptions = {},
): StationError {
  const allowHeader =
    allowedMethods !== undefined && allowedMethods.length > 0
      ? Array.from(new Set(allowedMethods.map((method) => method.toUpperCase())))
          .sort()
          .join(', ')
      : undefined;
  return new StationError('method_not_allowed', message, {
    ...options,
    headers: {
      ...(allowHeader !== undefined ? { Allow: allowHeader } : {}),
      ...options.headers,
    },
  });
}

/** Creates an HTTP `409` `idempotency_conflict` error. */
export function idempotencyConflictError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('idempotency_conflict', message, options);
}

/** Creates an HTTP `413` `payload_too_large` error. */
export function payloadTooLargeError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('payload_too_large', message, options);
}

/** Creates an HTTP `400` `validation_error` for malformed or missing JSON syntax per FR-1.4. */
export function badJsonError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('validation_error', message, {
    ...options,
    statusCode: 400,
  });
}

/** Creates an HTTP `422` `validation_error` for semantic input validation failures. */
export function validationError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('validation_error', message, options);
}

/** Creates an HTTP `422` `region_blocked` classified error. */
export function regionBlockedError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('region_blocked', message, options);
}

/** Creates an HTTP `429` `rate_limited` error. */
export function rateLimitedError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('rate_limited', message, options);
}

/** Creates an HTTP `500` `internal_error` error. */
export function internalError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('internal_error', message, options);
}

/** Creates an HTTP `502` `agent_no_media` classified upstream error. */
export function agentNoMediaError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('agent_no_media', message, options);
}

/** Creates an HTTP `502` `upstream_policy_block` classified upstream error. */
export function upstreamPolicyBlockError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('upstream_policy_block', message, options);
}

/** Creates an HTTP `502` `upstream_integrity_check_failed` classified upstream error. */
export function upstreamIntegrityCheckFailedError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('upstream_integrity_check_failed', message, options);
}

/** Creates an HTTP `502` `session_expired` classified upstream error (never client `401`). */
export function sessionExpiredError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('session_expired', message, options);
}

/** Creates an HTTP `502` `vm_suspended` classified upstream error. */
export function vmSuspendedError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('vm_suspended', message, options);
}

/** Creates an HTTP `502` `vm_unreachable_after_wake` classified upstream error. */
export function vmUnreachableAfterWakeError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('vm_unreachable_after_wake', message, options);
}

/** Creates an HTTP `503` `pool_exhausted` error. */
export function poolExhaustedError(
  message?: string,
  options: StationErrorOptions = {},
): StationError {
  return new StationError('pool_exhausted', message, options);
}
