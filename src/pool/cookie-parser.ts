import { StationError } from '../errors/station-error.ts';
import {
  LEGACY_REDACTED_COOKIE_NAMES,
  type ImportErrorRow,
  type SecretRedactor,
} from '../logger.ts';
import {
  type AccountCookies,
  type AccountRecord,
  type BulkCookieParseResult,
  DEFAULT_PROXY_ID,
  KNOWN_COOKIE_NAMES,
  type MaskedAccountCookies,
  type MaskedAccountRecord,
  type ParsedBulkCookieEntry,
  type ParsedStructuredAccountInput,
} from './types.ts';

const CONTROL_CHAR_PATTERN = /[\x00-\x1F\x7F]/;
const COOKIE_PREFIX_PATTERN = /^cookie\s*:\s*/i;
const NAMED_COOKIE_NAME_SET = new Set<string>(KNOWN_COOKIE_NAMES);
const LEGACY_DISALLOWED_COOKIE_NAME_SET = new Set<string>(
  LEGACY_REDACTED_COOKIE_NAMES.map((name) => name.toLowerCase()),
);
const DANGEROUS_PROPERTY_NAMES = new Set<string>(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_EXTRA_COOKIE_NAMES = new Set<string>([
  'datr',
  'sb',
  'xs',
  'fr',
  'c_user',
  'ps_l',
  'ps_n',
  'presence',
  'spin',
]);
const MIN_OPAQUE_EXTRA_SECRET_LENGTH = 12;

/**
 * Returns `true` when `name` matches a retired legacy cookie name that must be stripped
 * on parse/load and never persisted or emitted upstream.
 */
export function isLegacyDisallowedCookieName(name: string): boolean {
  return LEGACY_DISALLOWED_COOKIE_NAME_SET.has(name.trim().toLowerCase());
}

function isDangerousPropertyName(name: string): boolean {
  return DANGEROUS_PROPERTY_NAMES.has(name);
}

/**
 * Extracts sensitive cookie values from an {@link AccountCookies} jar for exact-match
 * secret registration and message scrubbing. Always includes the four named Hatch cookies
 * and includes sensitive or opaque-length extra jar cookies without registering short
 * non-secret values (e.g. `dpr=1`) that would corrupt timestamps or status codes in logs.
 */
export function extractCookieSecretValues(cookies: AccountCookies): string[] {
  const values: string[] = [];
  const seen = new Set<string>();

  const add = (value: string | undefined): void => {
    if (typeof value === 'string' && value.trim().length > 0 && !seen.has(value)) {
      seen.add(value);
      values.push(value);
    }
  };

  add(cookies.hatch_sess);
  add(cookies.hatch_vml);
  add(cookies.hatch_gw);
  add(cookies.hatch_native_auth_device);

  for (const [name, value] of Object.entries(cookies)) {
    if (NAMED_COOKIE_NAME_SET.has(name) || typeof value !== 'string') {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (
      SENSITIVE_EXTRA_COOKIE_NAMES.has(name.toLowerCase()) ||
      trimmed.length >= MIN_OPAQUE_EXTRA_SECRET_LENGTH
    ) {
      add(value);
    }
  }

  return values;
}

/** Options accepted by {@link CookieValidationError}. */
export interface CookieValidationErrorOptions {
  readonly param?: string | null;
  readonly fatalControlChar?: boolean;
}

/**
 * Validation error thrown when cookie fields, cookie strings, or bulk payloads
 * fail structural or security checks. Always maps to HTTP `422`.
 */
export class CookieValidationError extends StationError {
  readonly fatalControlChar: boolean;

  constructor(message: string, options: CookieValidationErrorOptions = {}) {
    super('validation_error', message, { param: options.param });
    this.name = 'CookieValidationError';
    this.fatalControlChar = options.fatalControlChar ?? false;
  }
}

/** Options accepted by {@link parseBulkCookieStrings}. */
export interface ParseBulkCookieOptions {
  readonly existingHatchSess?: ReadonlySet<string>;
  readonly redactor?: SecretRedactor;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Returns `true` when `value` contains CR (`\r`), LF (`\n`), or any ASCII control character.
 */
export function containsControlCharacters(value: string): boolean {
  return CONTROL_CHAR_PATTERN.test(value);
}

/**
 * Validates that a cookie name or value does not contain CR, LF, or any control characters.
 * Never includes the raw cookie value in the thrown error message.
 */
export function assertNoControlCharacters(value: string, fieldName: string): void {
  if (containsControlCharacters(value)) {
    throw new CookieValidationError(
      `Field "${fieldName}" contains forbidden CR/LF or control characters`,
      { param: fieldName, fatalControlChar: true },
    );
  }
}

function parseOptionalCookieField(
  source: Record<string, unknown>,
  fieldName: 'hatch_vml' | 'hatch_gw' | 'hatch_native_auth_device',
): string | undefined {
  const raw = source[fieldName];
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new CookieValidationError(`Field "${fieldName}" must be a string`, {
      param: fieldName,
    });
  }
  assertNoControlCharacters(raw, fieldName);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildCookiesObject(fields: {
  readonly hatch_sess: string;
  readonly hatch_vml?: string;
  readonly hatch_gw?: string;
  readonly hatch_native_auth_device?: string;
  readonly extra?: ReadonlyMap<string, string>;
}): AccountCookies {
  const cookies: { hatch_sess: string; [cookieName: string]: string | undefined } = {
    hatch_sess: fields.hatch_sess,
    ...(fields.hatch_vml !== undefined ? { hatch_vml: fields.hatch_vml } : {}),
    ...(fields.hatch_gw !== undefined ? { hatch_gw: fields.hatch_gw } : {}),
    ...(fields.hatch_native_auth_device !== undefined
      ? { hatch_native_auth_device: fields.hatch_native_auth_device }
      : {}),
  };

  if (fields.extra !== undefined) {
    for (const [name, value] of fields.extra) {
      if (
        name.length === 0 ||
        value.length === 0 ||
        NAMED_COOKIE_NAME_SET.has(name) ||
        isDangerousPropertyName(name) ||
        isLegacyDisallowedCookieName(name)
      ) {
        continue;
      }
      cookies[name] = value;
    }
  }

  return cookies;
}

/**
 * Parses and validates an exported/persisted `cookies` record, preserving all extra jar
 * cookies in stored order while stripping retired legacy cookie keys.
 */
export function parseAccountCookiesRecord(rawCookies: unknown): AccountCookies {
  if (!isPlainRecord(rawCookies)) {
    throw new CookieValidationError('Field "cookies" must be a JSON object', {
      param: 'cookies',
    });
  }

  const rawHatchSess = rawCookies['hatch_sess'];
  if (typeof rawHatchSess !== 'string') {
    throw new CookieValidationError('Field "hatch_sess" is required and must be a non-empty string', {
      param: 'hatch_sess',
    });
  }
  assertNoControlCharacters(rawHatchSess, 'hatch_sess');
  const hatchSess = rawHatchSess.trim();
  if (hatchSess.length === 0) {
    throw new CookieValidationError('Field "hatch_sess" must not be empty', {
      param: 'hatch_sess',
    });
  }

  const hatchVml = parseOptionalCookieField(rawCookies, 'hatch_vml');
  const hatchGw = parseOptionalCookieField(rawCookies, 'hatch_gw');
  const hatchNativeAuthDevice = parseOptionalCookieField(rawCookies, 'hatch_native_auth_device');

  const extra = new Map<string, string>();
  for (const [rawKey, rawValue] of Object.entries(rawCookies)) {
    if (
      NAMED_COOKIE_NAME_SET.has(rawKey) ||
      isDangerousPropertyName(rawKey) ||
      isLegacyDisallowedCookieName(rawKey)
    ) {
      continue;
    }
    if (rawValue === undefined || rawValue === null) {
      continue;
    }
    if (typeof rawValue !== 'string') {
      throw new CookieValidationError(`Field "${rawKey}" must be a string`, {
        param: rawKey,
      });
    }
    assertNoControlCharacters(rawKey, 'cookies');
    assertNoControlCharacters(rawValue, rawKey);
    const key = rawKey.trim();
    const value = rawValue.trim();
    if (
      key.length > 0 &&
      value.length > 0 &&
      !NAMED_COOKIE_NAME_SET.has(key) &&
      !isDangerousPropertyName(key) &&
      !isLegacyDisallowedCookieName(key)
    ) {
      extra.set(key, value);
    }
  }

  return buildCookiesObject({
    hatch_sess: hatchSess,
    hatch_vml: hatchVml,
    hatch_gw: hatchGw,
    hatch_native_auth_device: hatchNativeAuthDevice,
    extra,
  });
}

/**
 * Strips any retired legacy cookie keys from a persisted {@link AccountCookies} object
 * on load while preserving all remaining jar cookies in their stored order.
 */
export function sanitizeStoredCookies(cookies: AccountCookies): {
  readonly cookies: AccountCookies;
  readonly changed: boolean;
} {
  let changed = false;
  const sanitized: { hatch_sess: string; [cookieName: string]: string | undefined } = {
    hatch_sess: cookies.hatch_sess,
  };

  for (const [key, value] of Object.entries(cookies)) {
    if (key === 'hatch_sess') {
      continue;
    }
    if (isLegacyDisallowedCookieName(key) || isDangerousPropertyName(key)) {
      changed = true;
      continue;
    }
    if (typeof value === 'string') {
      sanitized[key] = value;
    } else if (value !== undefined) {
      changed = true;
    }
  }

  if (!changed) {
    return { cookies, changed: false };
  }

  return {
    cookies: sanitized,
    changed: true,
  };
}

/**
 * Validates and normalizes Form A structured cookie fields.
 * Requires non-empty `hatch_sess`, trims values, ignores empty optional fields,
 * rejects CR/LF/control characters, and defaults `proxyId` to `"direct"`.
 */
export function parseStructuredCookieFields(input: unknown): ParsedStructuredAccountInput {
  if (!isPlainRecord(input)) {
    throw new CookieValidationError('Structured cookie payload must be a JSON object');
  }

  const rawHatchSess = input['hatch_sess'];
  if (typeof rawHatchSess !== 'string') {
    throw new CookieValidationError('Field "hatch_sess" is required and must be a non-empty string', {
      param: 'hatch_sess',
    });
  }
  assertNoControlCharacters(rawHatchSess, 'hatch_sess');
  const hatchSess = rawHatchSess.trim();
  if (hatchSess.length === 0) {
    throw new CookieValidationError('Field "hatch_sess" must not be empty', {
      param: 'hatch_sess',
    });
  }

  const hatchVml = parseOptionalCookieField(input, 'hatch_vml');
  const hatchGw = parseOptionalCookieField(input, 'hatch_gw');
  const hatchNativeAuthDevice = parseOptionalCookieField(input, 'hatch_native_auth_device');

  let label = '';
  const rawLabel = input['label'];
  if (rawLabel !== undefined && rawLabel !== null) {
    if (typeof rawLabel !== 'string') {
      throw new CookieValidationError('Field "label" must be a string', { param: 'label' });
    }
    assertNoControlCharacters(rawLabel, 'label');
    label = rawLabel.trim();
  }

  let proxyId = DEFAULT_PROXY_ID;
  const rawProxyId = input['proxyId'];
  if (rawProxyId !== undefined && rawProxyId !== null) {
    if (typeof rawProxyId !== 'string') {
      throw new CookieValidationError('Field "proxyId" must be a string', { param: 'proxyId' });
    }
    assertNoControlCharacters(rawProxyId, 'proxyId');
    const trimmedProxy = rawProxyId.trim();
    if (trimmedProxy.length > 0) {
      proxyId = trimmedProxy;
    }
  }

  let videoCapable = true;
  const rawVideoCapable = input['videoCapable'];
  if (rawVideoCapable !== undefined && rawVideoCapable !== null) {
    if (typeof rawVideoCapable !== 'boolean') {
      throw new CookieValidationError('Field "videoCapable" must be a boolean', {
        param: 'videoCapable',
      });
    }
    videoCapable = rawVideoCapable;
  }

  return {
    cookies: buildCookiesObject({
      hatch_sess: hatchSess,
      hatch_vml: hatchVml,
      hatch_gw: hatchGw,
      hatch_native_auth_device: hatchNativeAuthDevice,
    }),
    label,
    proxyId,
    videoCapable,
  };
}

/**
 * Parses a single full cookie string (semicolon-delimited pairs with optional leading `Cookie:` prefix).
 * Trims whitespace, preserves all non-empty jar cookies in stored order, strips retired legacy keys,
 * rejects CR/LF/control characters, rejects multiple `hatch_sess` entries in one string, and requires
 * non-empty `hatch_sess`.
 */
export function parseCookieString(rawInput: string): AccountCookies {
  if (typeof rawInput !== 'string') {
    throw new CookieValidationError('Cookie string must be a string', { param: 'cookieString' });
  }
  if (containsControlCharacters(rawInput)) {
    throw new CookieValidationError('Cookie string contains forbidden CR/LF or control characters', {
      param: 'cookieString',
      fatalControlChar: true,
    });
  }

  const trimmedInput = rawInput.trim();
  if (trimmedInput.length === 0) {
    throw new CookieValidationError('Cookie string must not be empty', { param: 'cookieString' });
  }

  const withoutPrefix = trimmedInput.replace(COOKIE_PREFIX_PATTERN, '').trim();
  if (withoutPrefix.length === 0) {
    throw new CookieValidationError('Cookie string does not contain any cookie pairs', {
      param: 'cookieString',
    });
  }

  let hatchSess: string | undefined;
  let hatchSessCount = 0;
  let hatchVml: string | undefined;
  let hatchGw: string | undefined;
  let hatchNativeAuthDevice: string | undefined;
  const extraCookies = new Map<string, string>();

  const segments = withoutPrefix.split(';');
  for (const segment of segments) {
    const trimmedSegment = segment.trim();
    if (trimmedSegment.length === 0) {
      continue;
    }

    const equalsIndex = trimmedSegment.indexOf('=');
    if (equalsIndex <= 0) {
      continue;
    }

    const rawName = trimmedSegment.slice(0, equalsIndex);
    const rawValue = trimmedSegment.slice(equalsIndex + 1);
    assertNoControlCharacters(rawName, 'cookieString');
    assertNoControlCharacters(rawValue, 'cookieString');

    const name = rawName.trim();
    const value = rawValue.trim();
    if (name.length === 0 || isDangerousPropertyName(name) || isLegacyDisallowedCookieName(name)) {
      continue;
    }

    switch (name) {
      case 'hatch_sess': {
        hatchSessCount += 1;
        if (hatchSessCount > 1) {
          throw new CookieValidationError(
            'Block must contain exactly one account (multiple hatch_sess cookies found)',
            { param: 'cookieString' },
          );
        }
        if (value.length > 0) {
          hatchSess = value;
        }
        break;
      }
      case 'hatch_vml': {
        if (value.length > 0) {
          hatchVml = value;
        }
        break;
      }
      case 'hatch_gw': {
        if (value.length > 0) {
          hatchGw = value;
        }
        break;
      }
      case 'hatch_native_auth_device': {
        if (value.length > 0) {
          hatchNativeAuthDevice = value;
        }
        break;
      }
      default: {
        if (value.length > 0) {
          extraCookies.set(name, value);
        }
        break;
      }
    }
  }

  if (hatchSess === undefined || hatchSess.length === 0) {
    throw new CookieValidationError('Missing required cookie "hatch_sess"', {
      param: 'hatch_sess',
    });
  }

  return buildCookiesObject({
    hatch_sess: hatchSess,
    hatch_vml: hatchVml,
    hatch_gw: hatchGw,
    hatch_native_auth_device: hatchNativeAuthDevice,
    extra: extraCookies,
  });
}

interface RawLineBlock {
  readonly startLine: number;
  readonly lines: string[];
}

function splitIntoBlocks(rawInput: string): RawLineBlock[] {
  // Normalize CRLF line endings to LF; any stray bare CR remaining in a line will be caught by control-char checks.
  const normalized = rawInput.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  const blocks: RawLineBlock[] = [];
  let currentLines: string[] = [];
  let currentStartLine = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const lineNumber = index + 1;

    if (line.trim().length === 0) {
      if (currentLines.length > 0) {
        blocks.push({ startLine: currentStartLine, lines: currentLines });
        currentLines = [];
        currentStartLine = 0;
      }
      continue;
    }

    if (currentLines.length === 0) {
      currentStartLine = lineNumber;
    }
    currentLines.push(line);
  }

  if (currentLines.length > 0) {
    blocks.push({ startLine: currentStartLine, lines: currentLines });
  }

  return blocks;
}

function sanitizeErrorRow(row: ImportErrorRow, redactor?: SecretRedactor): ImportErrorRow {
  if (redactor !== undefined) {
    return redactor.redactImportErrorRow(row);
  }
  return row;
}

/**
 * Parses a single or multi-line bulk cookie string payload per FR-4.2:
 * - Splits blocks on one or more blank lines.
 * - Joins lines with `"; "` when individual lines lack `";"`; otherwise parses the block as-is.
 * - Enforces one account per block and skips duplicate `hatch_sess` (within batch or pool).
 * - Rejects CR/LF/control characters immediately with HTTP `422` {@link CookieValidationError}.
 * - Returns line-numbered error summaries scrubbed of any raw cookie values.
 */
export function parseBulkCookieStrings(
  rawInput: string,
  options: ParseBulkCookieOptions = {},
): BulkCookieParseResult {
  if (typeof rawInput !== 'string') {
    throw new CookieValidationError('Bulk cookie input must be a string', {
      param: 'cookieString',
    });
  }

  const blocks = splitIntoBlocks(rawInput);
  if (blocks.length === 0) {
    return {
      entries: [],
      errors: [sanitizeErrorRow({ line: 1, reason: 'Cookie string must not be empty' }, options.redactor)],
    };
  }

  const seenHatchSess = new Set<string>(options.existingHatchSess ?? []);
  const entries: ParsedBulkCookieEntry[] = [];
  const errors: ImportErrorRow[] = [];

  for (const block of blocks) {
    for (const rawLine of block.lines) {
      assertNoControlCharacters(rawLine, 'cookieString');
    }
    const allLinesLackSemicolon = block.lines.every((line) => !line.includes(';'));
    const candidate = allLinesLackSemicolon
      ? block.lines.map((line) => line.trim()).join('; ')
      : block.lines.join('\n');

    try {
      const cookies = parseCookieString(candidate);
      if (seenHatchSess.has(cookies.hatch_sess)) {
        errors.push(
          sanitizeErrorRow(
            { line: block.startLine, reason: 'duplicate hatch_sess' },
            options.redactor,
          ),
        );
        continue;
      }

      seenHatchSess.add(cookies.hatch_sess);
      entries.push({ line: block.startLine, cookies });
    } catch (error: unknown) {
      if (error instanceof CookieValidationError) {
        if (error.fatalControlChar) {
          throw error;
        }
        errors.push(
          sanitizeErrorRow(
            { line: block.startLine, reason: error.message },
            options.redactor,
          ),
        );
        continue;
      }
      throw error;
    }
  }

  return { entries, errors };
}

/**
 * Converts raw account cookies into boolean-only presence flags with zero raw values or previews.
 */
export function maskAccountCookies(cookies: AccountCookies): MaskedAccountCookies {
  return {
    hasHatchSess: cookies.hatch_sess.length > 0,
    hasHatchVml: typeof cookies.hatch_vml === 'string' && cookies.hatch_vml.length > 0,
    hasHatchGw: typeof cookies.hatch_gw === 'string' && cookies.hatch_gw.length > 0,
    hasHatchNativeAuthDevice:
      typeof cookies.hatch_native_auth_device === 'string' &&
      cookies.hatch_native_auth_device.length > 0,
  };
}

/**
 * Produces a masked account record safe for admin listings, single-account reads, and import summaries.
 */
export function maskAccount(account: AccountRecord): MaskedAccountRecord {
  return {
    id: account.id,
    label: account.label,
    cookies: maskAccountCookies(account.cookies),
    enabled: account.enabled,
    disabledReason: account.disabledReason,
    proxyId: account.proxyId,
    videoCapable: account.videoCapable !== false,
    plan: account.plan,
    tokenCredit: account.tokenCredit,
    stats: { ...account.stats },
    keepAlive: { ...account.keepAlive },
    needsRelogin: account.keepAlive.lastStatus === 'session_expired',
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  };
}
