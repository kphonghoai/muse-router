const BLANK_LINE_PATTERN = /^[ \t]*$/;
const OUTER_SPACE_TAB_PATTERN = /^[ \t]+|[ \t]+$/g;
const CONTROL_CHAR_PATTERN = /[\x00-\x1F\x7F]/;
const WHITESPACE_PATTERN = /\s/;
const INTEGER_STRING_PATTERN = /^\d+$/;
const URL_SCHEME_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const HOSTNAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV6_INNER_PATTERN = /^[0-9a-fA-F:]+$/;

const MIN_PORT = 1;
const MAX_PORT = 65535;
const MAX_HOSTNAME_LENGTH = 253;

/** Validation outcome for a proxy host input. */
export type ProxyHostValidationResult =
  | { readonly ok: true; readonly host: string }
  | { readonly ok: false; readonly reason: string };

/** Validation outcome for a proxy port input. */
export type ProxyPortValidationResult =
  | { readonly ok: true; readonly port: number }
  | { readonly ok: false; readonly reason: string };

/** Masked preview entry parsed from one valid bulk-import line (never stores raw password). */
export interface ParsedBulkProxyPreview {
  readonly line: number;
  readonly host: string;
  readonly port: number;
  readonly username: string | null;
  readonly hasPassword: boolean;
}

/** Per-line validation error produced by {@link parseBulkProxyLines} (always secret-free). */
export interface BulkProxyParseError {
  readonly line: number;
  readonly reason: string;
}

/** Options accepted by {@link parseBulkProxyLines}. */
export interface ParseBulkProxyLinesOptions {
  readonly existingKeys?: ReadonlySet<string>;
}

/** Structured client-side preview result returned by {@link parseBulkProxyLines}. */
export interface BulkProxyLinesParseResult {
  readonly entries: readonly ParsedBulkProxyPreview[];
  readonly skippedCount: number;
  readonly invalidCount: number;
  readonly errors: readonly BulkProxyParseError[];
}

type LineParseOutcome =
  | {
      readonly ok: true;
      readonly host: string;
      readonly port: number;
      readonly username: string | null;
      readonly hasPassword: boolean;
    }
  | { readonly ok: false; readonly reason: string };

function isPlausibleIpv6Literal(inner: string): boolean {
  if (inner.length === 0 || !inner.includes(':') || !IPV6_INNER_PATTERN.test(inner)) {
    return false;
  }
  const doubleColonParts = inner.split('::');
  if (doubleColonParts.length > 2) {
    return false;
  }
  const groups = inner.split(':').filter((part) => part.length > 0);
  if (groups.length > 8) {
    return false;
  }
  return groups.every((group) => group.length >= 1 && group.length <= 4);
}

/**
 * Validates an HTTP proxy host (`IP/Host`) client-side (IPv4, hostname, or bracketed IPv6).
 */
export function validateProxyHost(rawHost: string): ProxyHostValidationResult {
  if (CONTROL_CHAR_PATTERN.test(rawHost)) {
    return { ok: false, reason: 'IP/Host chứa ký tự điều khiển không hợp lệ.' };
  }
  const host = rawHost.trim();
  if (host.length === 0) {
    return { ok: false, reason: 'Trường IP/Host là bắt buộc và không được để trống.' };
  }
  if (
    WHITESPACE_PATTERN.test(host) ||
    host.includes('/') ||
    host.includes('@') ||
    host.includes('\\')
  ) {
    return { ok: false, reason: 'IP/Host chứa ký tự không hợp lệ (không nhập http:// hay dấu cách).' };
  }

  if (host.startsWith('[') || host.endsWith(']')) {
    if (!host.startsWith('[') || !host.endsWith(']')) {
      return { ok: false, reason: 'Địa chỉ IPv6 phải được đặt trong cặp dấu ngoặc vuông [...].' };
    }
    const inner = host.slice(1, -1);
    if (!isPlausibleIpv6Literal(inner)) {
      return { ok: false, reason: 'Địa chỉ IPv6 không hợp lệ.' };
    }
    return { ok: true, host };
  }

  if (host.includes(':')) {
    if (!isPlausibleIpv6Literal(host)) {
      return { ok: false, reason: 'IP/Host phải là tên miền, IPv4 hoặc IPv6 hợp lệ.' };
    }
    return { ok: true, host };
  }

  if (host.length > MAX_HOSTNAME_LENGTH || !HOSTNAME_PATTERN.test(host)) {
    return { ok: false, reason: 'IP/Host phải là tên miền, IPv4 hoặc IPv6 hợp lệ.' };
  }

  return { ok: true, host };
}

/**
 * Validates a numeric HTTP proxy port (`1`–`65535`) client-side.
 */
export function validateProxyPort(rawPort: string): ProxyPortValidationResult {
  if (CONTROL_CHAR_PATTERN.test(rawPort)) {
    return { ok: false, reason: 'Port chứa ký tự điều khiển không hợp lệ.' };
  }
  const trimmed = rawPort.trim();
  if (!INTEGER_STRING_PATTERN.test(trimmed)) {
    return { ok: false, reason: 'Port phải là số nguyên trong khoảng 1–65535.' };
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    return { ok: false, reason: 'Port phải là số nguyên trong khoảng 1–65535.' };
  }
  return { ok: true, port };
}

/**
 * Builds the canonical case-insensitive deduplication key (`<lowercaseHost>:<port>:<username>`).
 */
export function buildClientProxyDedupeKey(
  host: string,
  port: number,
  username: string | null,
): string {
  return `${host.toLowerCase()}:${port}:${username ?? ''}`;
}

function decodeCredentialSegment(rawValue: string): string | null {
  try {
    return decodeURIComponent(rawValue);
  } catch {
    return null;
  }
}

function splitAuthorityHostPort(hostPort: string):
  | { readonly ok: true; readonly host: string; readonly portStr: string }
  | { readonly ok: false; readonly reason: string } {
  if (hostPort.length === 0) {
    return { ok: false, reason: 'Thiếu IP/Host của proxy.' };
  }
  if (hostPort.startsWith('[')) {
    const closeBracket = hostPort.indexOf(']');
    if (closeBracket === -1) {
      return { ok: false, reason: 'Địa chỉ IPv6 không hợp lệ.' };
    }
    const host = hostPort.slice(0, closeBracket + 1);
    const remainder = hostPort.slice(closeBracket + 1);
    if (!remainder.startsWith(':') || remainder.length <= 1) {
      return { ok: false, reason: 'Thiếu Port của proxy.' };
    }
    return { ok: true, host, portStr: remainder.slice(1) };
  }

  const colonIndex = hostPort.indexOf(':');
  if (colonIndex === -1) {
    return { ok: false, reason: 'Thiếu Port của proxy.' };
  }
  if (hostPort.indexOf(':', colonIndex + 1) !== -1) {
    return { ok: false, reason: 'Cú pháp URL proxy không hợp lệ.' };
  }
  const host = hostPort.slice(0, colonIndex);
  const portStr = hostPort.slice(colonIndex + 1);
  if (host.length === 0) {
    return { ok: false, reason: 'Thiếu IP/Host của proxy.' };
  }
  if (portStr.length === 0) {
    return { ok: false, reason: 'Thiếu Port của proxy.' };
  }
  return { ok: true, host, portStr };
}

function finalizeLine(
  rawHost: string,
  rawPort: string,
  rawUsername: string | null,
  hasPassword: boolean,
): LineParseOutcome {
  const hostRes = validateProxyHost(rawHost);
  if (!hostRes.ok) {
    return hostRes;
  }
  const portRes = validateProxyPort(rawPort);
  if (!portRes.ok) {
    return portRes;
  }
  const username =
    rawUsername !== null && rawUsername.trim().length > 0 ? rawUsername.trim() : null;
  return {
    ok: true,
    host: hostRes.host,
    port: portRes.port,
    username,
    hasPassword,
  };
}

function parseHttpUrlLine(rest: string): LineParseOutcome {
  if (rest.length === 0) {
    return { ok: false, reason: 'Cú pháp URL proxy không hợp lệ.' };
  }
  if (rest.includes('?') || rest.includes('#')) {
    return { ok: false, reason: 'URL proxy không được chứa đường dẫn, query hoặc fragment.' };
  }

  let authority = rest;
  const slashIndex = rest.indexOf('/');
  if (slashIndex !== -1) {
    if (slashIndex !== rest.length - 1) {
      return { ok: false, reason: 'URL proxy không được chứa đường dẫn, query hoặc fragment.' };
    }
    authority = rest.slice(0, slashIndex);
  }

  if (authority.length === 0) {
    return { ok: false, reason: 'Thiếu IP/Host của proxy.' };
  }
  if (WHITESPACE_PATTERN.test(authority)) {
    return { ok: false, reason: 'Cú pháp URL proxy không hợp lệ.' };
  }

  let username: string | null = null;
  let hasPassword = false;
  let hostPort = authority;

  const atIndex = authority.indexOf('@');
  if (atIndex !== -1) {
    if (authority.indexOf('@', atIndex + 1) !== -1) {
      return { ok: false, reason: 'Cú pháp URL proxy không hợp lệ.' };
    }
    const userinfo = authority.slice(0, atIndex);
    hostPort = authority.slice(atIndex + 1);
    if (userinfo.length === 0) {
      return { ok: false, reason: 'Cú pháp URL proxy không hợp lệ.' };
    }

    const colonIndex = userinfo.indexOf(':');
    if (colonIndex === -1) {
      const decodedUser = decodeCredentialSegment(userinfo);
      if (decodedUser === null) {
        return { ok: false, reason: 'Mã hóa phần trăm trong thông tin đăng nhập không hợp lệ.' };
      }
      username = decodedUser;
    } else {
      const decodedUser = decodeCredentialSegment(userinfo.slice(0, colonIndex));
      const decodedPass = decodeCredentialSegment(userinfo.slice(colonIndex + 1));
      if (decodedUser === null || decodedPass === null) {
        return { ok: false, reason: 'Mã hóa phần trăm trong thông tin đăng nhập không hợp lệ.' };
      }
      username = decodedUser;
      hasPassword = decodedPass.length > 0;
    }
  }

  const split = splitAuthorityHostPort(hostPort);
  if (!split.ok) {
    return split;
  }
  return finalizeLine(split.host, split.portStr, username, hasPassword);
}

function parseColonSeparatedLine(trimmed: string): LineParseOutcome {
  let host: string;
  let remainder: string;

  if (trimmed.startsWith('[')) {
    const closeBracket = trimmed.indexOf(']');
    if (closeBracket === -1) {
      return { ok: false, reason: 'Địa chỉ IPv6 không hợp lệ.' };
    }
    host = trimmed.slice(0, closeBracket + 1);
    const afterBracket = trimmed.slice(closeBracket + 1);
    if (!afterBracket.startsWith(':')) {
      return { ok: false, reason: 'Thiếu Port của proxy.' };
    }
    remainder = afterBracket.slice(1);
  } else {
    const firstColon = trimmed.indexOf(':');
    if (firstColon === -1) {
      return {
        ok: false,
        reason: 'Định dạng không hợp lệ; hỗ trợ host:port, host:port:user:pass hoặc http://user:pass@host:port.',
      };
    }
    host = trimmed.slice(0, firstColon);
    remainder = trimmed.slice(firstColon + 1);
    if (host.length === 0) {
      return { ok: false, reason: 'Thiếu IP/Host của proxy.' };
    }
  }

  const secondColon = remainder.indexOf(':');
  if (secondColon === -1) {
    if (remainder.length === 0) {
      return { ok: false, reason: 'Thiếu Port của proxy.' };
    }
    return finalizeLine(host, remainder, null, false);
  }

  const portStr = remainder.slice(0, secondColon);
  const credentialPart = remainder.slice(secondColon + 1);
  const thirdColon = credentialPart.indexOf(':');
  if (thirdColon === -1) {
    return { ok: false, reason: 'Thông tin xác thực chưa đầy đủ; cần dạng host:port:username:password.' };
  }

  const username = credentialPart.slice(0, thirdColon);
  const password = credentialPart.slice(thirdColon + 1);
  if (username.trim().length === 0 || password.length === 0) {
    return { ok: false, reason: 'Thông tin xác thực chưa đầy đủ; cần dạng host:port:username:password.' };
  }

  return finalizeLine(host, portStr, username, true);
}

function parseSingleBulkLine(trimmed: string): LineParseOutcome {
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    return { ok: false, reason: 'Dòng proxy chứa ký tự điều khiển không hợp lệ.' };
  }
  if (trimmed.startsWith('://')) {
    return { ok: false, reason: 'Cú pháp URL proxy không hợp lệ.' };
  }

  const schemeMatch = URL_SCHEME_PATTERN.exec(trimmed);
  if (schemeMatch !== null) {
    const scheme = (schemeMatch[1] ?? '').toLowerCase();
    if (scheme !== 'http') {
      return { ok: false, reason: 'Giao thức proxy không được hỗ trợ; chỉ hỗ trợ HTTP.' };
    }
    return parseHttpUrlLine(trimmed.slice(schemeMatch[0].length));
  }

  return parseColonSeparatedLine(trimmed);
}

/**
 * Parses multi-line HTTP proxy paste text client-side into masked preview entries,
 * duplicate skip counts, and secret-free line-numbered validation errors.
 * Never retains or echoes proxy passwords in returned preview rows or error reasons.
 */
export function parseBulkProxyLines(
  rawText: string,
  options: ParseBulkProxyLinesOptions = {},
): BulkProxyLinesParseResult {
  const seenKeys = new Set<string>(options.existingKeys ?? []);
  const entries: ParsedBulkProxyPreview[] = [];
  const errors: BulkProxyParseError[] = [];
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
    const outcome = parseSingleBulkLine(trimmed);

    if (!outcome.ok) {
      invalidCount += 1;
      errors.push({ line: lineNumber, reason: outcome.reason });
      continue;
    }

    const dedupeKey = buildClientProxyDedupeKey(outcome.host, outcome.port, outcome.username);
    if (seenKeys.has(dedupeKey)) {
      skippedCount += 1;
      continue;
    }

    seenKeys.add(dedupeKey);
    entries.push({
      line: lineNumber,
      host: outcome.host,
      port: outcome.port,
      username: outcome.username,
      hasPassword: outcome.hasPassword,
    });
  }

  return {
    entries,
    skippedCount,
    invalidCount,
    errors,
  };
}
