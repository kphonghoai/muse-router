import {
  CookieValidationError,
  parseAccountCookiesRecord,
  parseCookieString,
} from '../pool/cookie-parser.ts';
import type { AccountCookies } from '../pool/types.ts';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCookieEditorJsonArray(rawText: string): AccountCookies {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new CookieValidationError('Cookie Editor JSON export is invalid JSON', {
      param: 'cookieString',
    });
  }

  if (!Array.isArray(parsed)) {
    throw new CookieValidationError('Cookie Editor JSON export must be an array of cookies', {
      param: 'cookieString',
    });
  }

  const rawMap: Record<string, string> = {};
  for (const item of parsed) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const rawName = item['name'];
    const rawValue = item['value'];
    if (typeof rawName !== 'string' || typeof rawValue !== 'string') {
      continue;
    }
    const name = rawName.trim();
    const value = rawValue.trim();
    if (
      name.length > 0 &&
      value.length > 0 &&
      name !== '__proto__' &&
      name !== 'constructor' &&
      name !== 'prototype'
    ) {
      rawMap[name] = value;
    }
  }

  return parseAccountCookiesRecord(rawMap);
}

function parseNetscapeCookieFile(rawText: string): AccountCookies {
  const rawMap: Record<string, string> = {};
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }
    let line = trimmed;
    if (line.startsWith('#HttpOnly_')) {
      line = line.slice('#HttpOnly_'.length);
    } else if (line.startsWith('#')) {
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 7) {
      continue;
    }
    const name = (cols[5] ?? '').trim();
    const value = (cols[6] ?? '').trim();
    if (
      name.length > 0 &&
      value.length > 0 &&
      name !== '__proto__' &&
      name !== 'constructor' &&
      name !== 'prototype'
    ) {
      rawMap[name] = value;
    }
  }

  return parseAccountCookiesRecord(rawMap);
}

/**
 * Parses cookie file content exported by Cookie Editor (`header_string`, `json` array,
 * or `netscape` format) into a validated {@link AccountCookies} object containing `hatch_sess`.
 */
export function parseCookieExportContent(rawContent: string): AccountCookies {
  const normalized = rawContent.replace(/^\uFEFF/, '').trim();
  if (normalized.length === 0) {
    throw new CookieValidationError('Cookie export file is empty', { param: 'cookieString' });
  }

  if (normalized.startsWith('[')) {
    return parseCookieEditorJsonArray(normalized);
  }

  if (
    normalized.startsWith('# Netscape HTTP Cookie File') ||
    normalized.startsWith('#HttpOnly_')
  ) {
    return parseNetscapeCookieFile(normalized);
  }

  const singleLine = normalized.replace(/[\r\n]+/g, '; ');
  return parseCookieString(singleLine);
}
