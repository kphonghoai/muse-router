/** Placeholder string substituted for all redacted secrets. */
export const REDACTED_VALUE = '[REDACTED]';

/** Supported structured log severity levels. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

/** Minimal shape for bulk-import error rows scrubbed before persistence or response. */
export interface ImportErrorRow {
  readonly line: number;
  readonly reason: string;
}

/** Options for constructing a {@link StationLogger}. */
export interface LoggerOptions {
  readonly level?: LogLevel;
  readonly redactor?: SecretRedactor;
  readonly writer?: (line: string, level: Exclude<LogLevel, 'silent'>) => void;
  readonly clock?: () => Date;
}

const LOG_LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const M2A_KEY_PATTERN = /\bm2a_[A-Za-z0-9_-]+/g;
const URL_CREDENTIALS_PATTERN =
  /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@/\s'"]+):([^\s/'"]+)@/g;
const SENSITIVE_HEADER_LINE_PATTERN =
  /(\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)([^\r\n]+)/gi;
/**
 * Legacy typo cookie names kept strictly in redaction lists as defense-in-depth
 * and stripped on parse/load so they are never persisted or emitted upstream.
 */
export const LEGACY_REDACTED_COOKIE_NAMES = ['hatch_vmi'] as const;

const MUSE_COOKIE_PAIR_PATTERN =
  /(\b(?:hatch_sess|hatch_vml|hatch_vmi|hatch_gw|hatch_native_auth_device|datr)\s*=\s*)([^;\r\n\s,'"}]+)/gi;

const SENSITIVE_FIELD_KEYS = new Set<string>([
  'hatch_sess',
  'hatch_vml',
  ...LEGACY_REDACTED_COOKIE_NAMES,
  'hatch_gw',
  'hatch_native_auth_device',
  'datr',
  'authorization',
  'cookie',
  'proxy-authorization',
  'proxyauthorization',
  'set-cookie',
  'setcookie',
  'password',
  'proxypassword',
  'proxy_password',
  'apikey',
  'api_key',
  'keyhash',
  'key_hash',
  'salt',
  'secret',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Centralized secret redactor that scrubs Muse cookies, `m2a_` API keys,
 * sensitive HTTP headers, URL-embedded credentials, and registered exact secrets.
 */
export class SecretRedactor {
  private readonly registeredSecrets = new Set<string>();

  /** Registers an exact secret value to be scrubbed wherever it appears. */
  registerSecret(secret: string | null | undefined): void {
    if (typeof secret !== 'string') {
      return;
    }
    if (secret.trim().length === 0) {
      return;
    }
    this.registeredSecrets.add(secret);
  }

  /** Removes a previously registered secret from exact-match scrubbing. */
  unregisterSecret(secret: string): void {
    this.registeredSecrets.delete(secret);
  }

  /** Clears all registered exact secrets. */
  clearSecrets(): void {
    this.registeredSecrets.clear();
  }

  /** Scrubs all sensitive patterns and registered secrets from a text string. */
  redactString(input: string): string {
    let result = input;

    if (this.registeredSecrets.size > 0) {
      const sortedSecrets = Array.from(this.registeredSecrets).sort(
        (left, right) => right.length - left.length,
      );
      for (const secret of sortedSecrets) {
        result = result.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED_VALUE);
      }
    }

    result = result.replace(M2A_KEY_PATTERN, REDACTED_VALUE);
    result = result.replace(URL_CREDENTIALS_PATTERN, `$1${REDACTED_VALUE}@`);
    result = result.replace(SENSITIVE_HEADER_LINE_PATTERN, `$1${REDACTED_VALUE}`);
    result = result.replace(MUSE_COOKIE_PAIR_PATTERN, `$1${REDACTED_VALUE}`);

    return result;
  }

  /** Recursively scrubs strings, objects, arrays, and Error instances while guarding circular references. */
  redactValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
    if (typeof value === 'string') {
      return this.redactString(value);
    }
    if (
      value === null ||
      value === undefined ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      return value;
    }
    if (typeof value === 'bigint') {
      return value.toString();
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (typeof value !== 'object') {
      return this.redactString(String(value));
    }

    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);

    if (value instanceof Error) {
      const scrubbedError: Record<string, unknown> = {
        name: this.redactString(value.name),
        message: this.redactString(value.message),
      };
      if (typeof value.stack === 'string') {
        scrubbedError['stack'] = this.redactString(value.stack);
      }
      if ('cause' in value && value.cause !== undefined) {
        scrubbedError['cause'] = this.redactValue(value.cause, seen);
      }
      for (const [key, propValue] of Object.entries(value)) {
        const normalizedKey = key.toLowerCase();
        scrubbedError[this.redactString(key)] = SENSITIVE_FIELD_KEYS.has(normalizedKey)
          ? REDACTED_VALUE
          : this.redactValue(propValue, seen);
      }
      return scrubbedError;
    }

    if (Array.isArray(value)) {
      return value.map((item) => this.redactValue(item, seen));
    }

    const output: Record<string, unknown> = {};
    for (const [key, propValue] of Object.entries(value)) {
      const safeKey = this.redactString(key);
      const normalizedKey = key.toLowerCase();

      if (normalizedKey === 'cookies') {
        if (isPlainObject(propValue)) {
          const scrubbedCookies: Record<string, unknown> = {};
          for (const cookieKey of Object.keys(propValue)) {
            scrubbedCookies[this.redactString(cookieKey)] = REDACTED_VALUE;
          }
          output[safeKey] = scrubbedCookies;
        } else {
          output[safeKey] = REDACTED_VALUE;
        }
        continue;
      }

      if (SENSITIVE_FIELD_KEYS.has(normalizedKey)) {
        output[safeKey] = REDACTED_VALUE;
        continue;
      }

      output[safeKey] = this.redactValue(propValue, seen);
    }
    return output;
  }

  /** Produces a scrubbed single-string error message safe for persistence (e.g., keepAlive.lastError). */
  redactErrorForPersistence(error: unknown): string {
    if (error instanceof Error) {
      return this.redactString(error.message);
    }
    if (typeof error === 'string') {
      return this.redactString(error);
    }
    return this.redactString(String(error));
  }

  /** Produces a scrubbed copy of a bulk-import error row safe for persistence and API responses. */
  redactImportErrorRow<T extends ImportErrorRow>(row: T): T {
    return {
      ...row,
      reason: this.redactString(row.reason),
    };
  }
}

function defaultWriter(line: string, level: Exclude<LogLevel, 'silent'>): void {
  const stream = level === 'warn' || level === 'error' ? process.stderr : process.stdout;
  stream.write(`${line}\n`);
}

/**
 * Structured JSON-line logger with mandatory recursive secret redaction.
 */
export class StationLogger {
  readonly redactor: SecretRedactor;
  private readonly level: LogLevel;
  private readonly writer: (line: string, level: Exclude<LogLevel, 'silent'>) => void;
  private readonly clock: () => Date;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? 'info';
    this.redactor = options.redactor ?? new SecretRedactor();
    this.writer = options.writer ?? defaultWriter;
    this.clock = options.clock ?? (() => new Date());
  }

  /** Registers an exact secret value on the underlying redactor. */
  registerSecret(secret: string | null | undefined): void {
    this.redactor.registerSecret(secret);
  }

  /** Unregisters a previously registered secret value. */
  unregisterSecret(secret: string): void {
    this.redactor.unregisterSecret(secret);
  }

  /** Emits a debug-level structured log entry if enabled by the configured level. */
  debug(message: string, context?: Record<string, unknown>): void {
    this.emit('debug', message, context);
  }

  /** Emits an info-level structured log entry if enabled by the configured level. */
  info(message: string, context?: Record<string, unknown>): void {
    this.emit('info', message, context);
  }

  /** Emits a warn-level structured log entry if enabled by the configured level. */
  warn(message: string, context?: Record<string, unknown>): void {
    this.emit('warn', message, context);
  }

  /** Emits an error-level structured log entry if enabled by the configured level. */
  error(message: string, context?: Record<string, unknown>): void {
    this.emit('error', message, context);
  }

  private emit(
    level: Exclude<LogLevel, 'silent'>,
    message: string,
    context?: Record<string, unknown>,
  ): void {
    if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[this.level]) {
      return;
    }

    const entry: Record<string, unknown> = {
      timestamp: this.clock().toISOString(),
      level,
      message: this.redactor.redactString(message),
    };

    if (context !== undefined) {
      entry['context'] = this.redactor.redactValue(context);
    }

    const serialized = this.redactor.redactString(JSON.stringify(entry));
    this.writer(serialized, level);
  }
}

/** Creates a configured {@link StationLogger} instance. */
export function createLogger(options?: LoggerOptions): StationLogger {
  return new StationLogger(options);
}
