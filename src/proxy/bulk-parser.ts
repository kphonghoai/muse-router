import { isStationError } from '../errors/station-error.ts';
import { SecretRedactor } from '../logger.ts';
import { buildProxyDedupeKey, validateCreateProxyInput } from './proxy-validator.ts';
import type { BulkProxyImportError, CreateProxyInput } from './types.ts';

const BLANK_LINE_PATTERN = /^[ \t]*$/;
const OUTER_SPACE_TAB_PATTERN = /^[ \t]+|[ \t]+$/g;
const CONTROL_CHAR_PATTERN = /[\x00-\x1F\x7F]/;
const WHITESPACE_PATTERN = /\s/;
const URL_SCHEME_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;

const DEFAULT_REDACTOR = new SecretRedactor();

const UNSUPPORTED_PROTOCOL_REASON = 'unsupported proxy protocol; only HTTP proxies are supported';
const CONTROL_CHAR_REASON = 'proxy entry contains forbidden control characters';
const INVALID_URL_SYNTAX_REASON = 'invalid proxy URL syntax';
const INVALID_URL_PATH_REASON = 'proxy URL must not include a path, query, or fragment';
const INVALID_PERCENT_ENCODING_REASON = 'invalid percent-encoding in proxy credentials';
const MISSING_HOST_REASON = 'missing proxy host';
const MISSING_PORT_REASON = 'missing proxy port';
const INVALID_IPV6_HOST_REASON = 'invalid IPv6 proxy host';
const INVALID_FORMAT_REASON = 'invalid proxy format; expected host:port or HTTP proxy URL';
const INCOMPLETE_CREDENTIALS_REASON =
  'incomplete proxy credentials; expected host:port:username:password';

/** Options accepted by {@link parseBulkProxies}. */
export interface ParseBulkProxiesOptions {
  readonly existingKeys?: ReadonlySet<string>;
  readonly redactor?: SecretRedactor;
}

/** Validated proxy entry extracted from a single bulk-import line. */
export interface ParsedBulkProxyEntry {
  readonly line: number;
  readonly input: CreateProxyInput;
  readonly dedupeKey: string;
}

/** Structured result returned by {@link parseBulkProxies}. */
export interface BulkProxyParseResult {
  readonly entries: ParsedBulkProxyEntry[];
  readonly skippedCount: number;
  readonly invalidCount: number;
  readonly errors: BulkProxyImportError[];
}

type LineParseOutcome =
  | { readonly ok: true; readonly input: CreateProxyInput }
  | { readonly ok: false; readonly reason: string };

function decodeUrlCredential(rawValue: string): string | null {
  try {
    return decodeURIComponent(rawValue);
  } catch {
    return null;
  }
}

function splitHostAndPort(hostPort: string):
  | { readonly ok: true; readonly host: string; readonly portStr: string }
  | { readonly ok: false; readonly reason: string } {
  if (hostPort.length === 0) {
    return { ok: false, reason: MISSING_HOST_REASON };
  }

  if (hostPort.startsWith('[')) {
    const closeBracket = hostPort.indexOf(']');
    if (closeBracket === -1) {
      return { ok: false, reason: INVALID_IPV6_HOST_REASON };
    }
    const host = hostPort.slice(0, closeBracket + 1);
    const remainder = hostPort.slice(closeBracket + 1);
    if (!remainder.startsWith(':')) {
      return { ok: false, reason: MISSING_PORT_REASON };
    }
    const portStr = remainder.slice(1);
    if (portStr.length === 0) {
      return { ok: false, reason: MISSING_PORT_REASON };
    }
    return { ok: true, host, portStr };
  }

  const colonIndex = hostPort.indexOf(':');
  if (colonIndex === -1) {
    return { ok: false, reason: MISSING_PORT_REASON };
  }
  if (hostPort.indexOf(':', colonIndex + 1) !== -1) {
    return { ok: false, reason: INVALID_URL_SYNTAX_REASON };
  }

  const host = hostPort.slice(0, colonIndex);
  const portStr = hostPort.slice(colonIndex + 1);
  if (host.length === 0) {
    return { ok: false, reason: MISSING_HOST_REASON };
  }
  if (portStr.length === 0) {
    return { ok: false, reason: MISSING_PORT_REASON };
  }
  return { ok: true, host, portStr };
}

function finalizeValidatedProxy(candidate: {
  readonly host: string;
  readonly port: string;
  readonly username: string | null;
  readonly password: string | null;
}): LineParseOutcome {
  try {
    const validated = validateCreateProxyInput({
      host: candidate.host,
      port: candidate.port,
      type: 'HTTP',
      username: candidate.username,
      password: candidate.password,
      displayName: null,
    });
    return { ok: true, input: validated };
  } catch (error: unknown) {
    if (isStationError(error)) {
      return { ok: false, reason: error.message };
    }
    return { ok: false, reason: INVALID_FORMAT_REASON };
  }
}

function parseHttpUrlLine(rest: string): LineParseOutcome {
  if (rest.length === 0) {
    return { ok: false, reason: INVALID_URL_SYNTAX_REASON };
  }
  if (rest.includes('?') || rest.includes('#')) {
    return { ok: false, reason: INVALID_URL_PATH_REASON };
  }

  let authority = rest;
  const slashIndex = rest.indexOf('/');
  if (slashIndex !== -1) {
    if (slashIndex !== rest.length - 1) {
      return { ok: false, reason: INVALID_URL_PATH_REASON };
    }
    authority = rest.slice(0, slashIndex);
  }

  if (authority.length === 0) {
    return { ok: false, reason: MISSING_HOST_REASON };
  }
  if (WHITESPACE_PATTERN.test(authority)) {
    return { ok: false, reason: INVALID_URL_SYNTAX_REASON };
  }

  let username: string | null = null;
  let password: string | null = null;
  let hostPort = authority;

  const atIndex = authority.indexOf('@');
  if (atIndex !== -1) {
    if (authority.indexOf('@', atIndex + 1) !== -1) {
      return { ok: false, reason: INVALID_URL_SYNTAX_REASON };
    }
    const userinfo = authority.slice(0, atIndex);
    hostPort = authority.slice(atIndex + 1);
    if (userinfo.length === 0) {
      return { ok: false, reason: INVALID_URL_SYNTAX_REASON };
    }

    const colonIndex = userinfo.indexOf(':');
    if (colonIndex === -1) {
      const decodedUser = decodeUrlCredential(userinfo);
      if (decodedUser === null) {
        return { ok: false, reason: INVALID_PERCENT_ENCODING_REASON };
      }
      username = decodedUser;
    } else {
      const decodedUser = decodeUrlCredential(userinfo.slice(0, colonIndex));
      const decodedPass = decodeUrlCredential(userinfo.slice(colonIndex + 1));
      if (decodedUser === null || decodedPass === null) {
        return { ok: false, reason: INVALID_PERCENT_ENCODING_REASON };
      }
      username = decodedUser;
      password = decodedPass;
    }
  }

  const split = splitHostAndPort(hostPort);
  if (!split.ok) {
    return split;
  }

  return finalizeValidatedProxy({
    host: split.host,
    port: split.portStr,
    username,
    password,
  });
}

function parseColonSeparatedLine(trimmed: string): LineParseOutcome {
  let host: string;
  let remainder: string;

  if (trimmed.startsWith('[')) {
    const closeBracket = trimmed.indexOf(']');
    if (closeBracket === -1) {
      return { ok: false, reason: INVALID_IPV6_HOST_REASON };
    }
    host = trimmed.slice(0, closeBracket + 1);
    const afterBracket = trimmed.slice(closeBracket + 1);
    if (!afterBracket.startsWith(':')) {
      return { ok: false, reason: MISSING_PORT_REASON };
    }
    remainder = afterBracket.slice(1);
  } else {
    const firstColon = trimmed.indexOf(':');
    if (firstColon === -1) {
      return { ok: false, reason: INVALID_FORMAT_REASON };
    }
    host = trimmed.slice(0, firstColon);
    remainder = trimmed.slice(firstColon + 1);
    if (host.length === 0) {
      return { ok: false, reason: MISSING_HOST_REASON };
    }
  }

  const secondColon = remainder.indexOf(':');
  if (secondColon === -1) {
    if (remainder.length === 0) {
      return { ok: false, reason: MISSING_PORT_REASON };
    }
    return finalizeValidatedProxy({
      host,
      port: remainder,
      username: null,
      password: null,
    });
  }

  const portStr = remainder.slice(0, secondColon);
  const credentialPart = remainder.slice(secondColon + 1);
  const thirdColon = credentialPart.indexOf(':');
  if (thirdColon === -1) {
    return { ok: false, reason: INCOMPLETE_CREDENTIALS_REASON };
  }

  const username = credentialPart.slice(0, thirdColon);
  const password = credentialPart.slice(thirdColon + 1);
  if (username.trim().length === 0 || password.length === 0) {
    return { ok: false, reason: INCOMPLETE_CREDENTIALS_REASON };
  }

  return finalizeValidatedProxy({
    host,
    port: portStr,
    username,
    password,
  });
}

function parseSingleLine(trimmed: string): LineParseOutcome {
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    return { ok: false, reason: CONTROL_CHAR_REASON };
  }

  if (trimmed.startsWith('://')) {
    return { ok: false, reason: INVALID_URL_SYNTAX_REASON };
  }

  const schemeMatch = URL_SCHEME_PATTERN.exec(trimmed);
  if (schemeMatch !== null) {
    const scheme = (schemeMatch[1] ?? '').toLowerCase();
    if (scheme !== 'http') {
      return { ok: false, reason: UNSUPPORTED_PROTOCOL_REASON };
    }
    return parseHttpUrlLine(trimmed.slice(schemeMatch[0].length));
  }

  return parseColonSeparatedLine(trimmed);
}

/**
 * Parses multi-line bulk HTTP proxy input supporting:
 * - `host:port` (including bracketed IPv6 `[::1]:8080`)
 * - `host:port:username:password` (preserving colons inside passwords)
 * - `http://user:pass@host:port` (decoding percent-encoded credentials, optional trailing `/`)
 * - `http://host:port` (optional trailing `/`)
 *
 * Skips blank lines silently, deduplicates against `existingKeys` and within the batch
 * using case-insensitive `host` + `port` + `username`, and returns fixed, secret-free
 * validation error reasons scrubbed via {@link SecretRedactor.redactImportErrorRow}.
 */
export function parseBulkProxies(
  rawText: string,
  options: ParseBulkProxiesOptions = {},
): BulkProxyParseResult {
  const redactor = options.redactor ?? DEFAULT_REDACTOR;
  const seenKeys = new Set<string>(options.existingKeys ?? []);
  const entries: ParsedBulkProxyEntry[] = [];
  const errors: BulkProxyImportError[] = [];
  let skippedCount = 0;
  let invalidCount = 0;

  const lines = rawText.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? '';
    if (BLANK_LINE_PATTERN.test(rawLine)) {
      continue;
    }

    const lineNumber = index + 1;
    const trimmed = rawLine.replace(OUTER_SPACE_TAB_PATTERN, '');
    const outcome = parseSingleLine(trimmed);

    if (!outcome.ok) {
      invalidCount += 1;
      errors.push(
        redactor.redactImportErrorRow({
          line: lineNumber,
          reason: outcome.reason,
        }),
      );
      continue;
    }

    const dedupeKey = buildProxyDedupeKey(
      outcome.input.host,
      outcome.input.port,
      outcome.input.username,
    );
    if (seenKeys.has(dedupeKey)) {
      skippedCount += 1;
      continue;
    }

    seenKeys.add(dedupeKey);
    entries.push({
      line: lineNumber,
      input: outcome.input,
      dedupeKey,
    });
  }

  return {
    entries,
    skippedCount,
    invalidCount,
    errors,
  };
}
