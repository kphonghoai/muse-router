import net from 'node:net';

import { validationError } from '../errors/station-error.ts';
import type { CreateProxyInput, MaskedProxyRecord, ProxyRecord, ProxyType } from './types.ts';

const CONTROL_CHAR_PATTERN = /[\x00-\x1F\x7F]/;
const WHITESPACE_PATTERN = /\s/;
const INTEGER_STRING_PATTERN = /^\d+$/;
const HOSTNAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

const MIN_PORT = 1;
const MAX_PORT = 65535;
const MAX_HOSTNAME_LENGTH = 253;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNoControlChars(value: string, fieldName: string): void {
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw validationError(
      `Field "${fieldName}" contains forbidden CR/LF or control characters`,
      { param: fieldName },
    );
  }
}

function validateHost(rawHost: unknown): string {
  if (typeof rawHost !== 'string') {
    throw validationError('Field "host" is required and must be a non-empty string', {
      param: 'host',
    });
  }
  assertNoControlChars(rawHost, 'host');
  const host = rawHost.trim();
  if (host.length === 0) {
    throw validationError('Field "host" must not be empty', { param: 'host' });
  }
  if (
    WHITESPACE_PATTERN.test(host) ||
    host.includes('/') ||
    host.includes('@') ||
    host.includes('\\')
  ) {
    throw validationError('Field "host" contains forbidden characters', { param: 'host' });
  }

  if (host.startsWith('[') || host.endsWith(']')) {
    if (!host.startsWith('[') || !host.endsWith(']')) {
      throw validationError('Field "host" must be a valid bracketed IPv6 literal', {
        param: 'host',
      });
    }
    const inner = host.slice(1, -1);
    if (net.isIP(inner) !== 6) {
      throw validationError('Field "host" must be a valid bracketed IPv6 literal', {
        param: 'host',
      });
    }
    return host;
  }

  if (host.includes(':')) {
    if (net.isIP(host) !== 6) {
      throw validationError('Field "host" must be a valid hostname, IPv4, or IPv6 address', {
        param: 'host',
      });
    }
    return host;
  }

  if (host.length > MAX_HOSTNAME_LENGTH || !HOSTNAME_PATTERN.test(host)) {
    throw validationError('Field "host" must be a valid hostname, IPv4, or IPv6 address', {
      param: 'host',
    });
  }

  return host;
}

function validatePort(rawPort: unknown): number {
  let portNumber: number;
  if (typeof rawPort === 'number') {
    portNumber = rawPort;
  } else if (typeof rawPort === 'string') {
    assertNoControlChars(rawPort, 'port');
    const trimmed = rawPort.trim();
    if (!INTEGER_STRING_PATTERN.test(trimmed)) {
      throw validationError('Field "port" must be an integer between 1 and 65535', {
        param: 'port',
      });
    }
    portNumber = Number(trimmed);
  } else {
    throw validationError('Field "port" must be an integer between 1 and 65535', {
      param: 'port',
    });
  }

  if (!Number.isInteger(portNumber) || portNumber < MIN_PORT || portNumber > MAX_PORT) {
    throw validationError('Field "port" must be an integer between 1 and 65535', {
      param: 'port',
    });
  }

  return portNumber;
}

function validateProxyType(rawType: unknown): ProxyType {
  if (rawType === undefined || rawType === null) {
    return 'HTTP';
  }
  if (typeof rawType !== 'string') {
    throw validationError('Unsupported proxy protocol; only HTTP proxies are supported', {
      param: 'type',
    });
  }
  assertNoControlChars(rawType, 'type');
  const normalized = rawType.trim().toUpperCase();
  if (normalized !== 'HTTP') {
    throw validationError('Unsupported proxy protocol; only HTTP proxies are supported', {
      param: 'type',
    });
  }
  return 'HTTP';
}

function validateOptionalTrimmedString(rawValue: unknown, fieldName: string): string | null {
  if (rawValue === undefined || rawValue === null) {
    return null;
  }
  if (typeof rawValue !== 'string') {
    throw validationError(`Field "${fieldName}" must be a string or null`, { param: fieldName });
  }
  assertNoControlChars(rawValue, fieldName);
  const trimmed = rawValue.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validateOptionalPassword(rawPassword: unknown): string | null {
  if (rawPassword === undefined || rawPassword === null) {
    return null;
  }
  if (typeof rawPassword !== 'string') {
    throw validationError('Field "password" must be a string or null', { param: 'password' });
  }
  assertNoControlChars(rawPassword, 'password');
  return rawPassword.length > 0 ? rawPassword : null;
}

/**
 * Validates and normalizes an incoming single-proxy creation payload.
 * Throws a `StationError` (`422` `validation_error`) on invalid host, port,
 * unsupported protocol type, or forbidden control characters.
 */
export function validateCreateProxyInput(input: unknown): CreateProxyInput {
  if (!isPlainRecord(input)) {
    throw validationError('Proxy payload must be a JSON object');
  }

  const host = validateHost(input['host']);
  const port = validatePort(input['port']);
  const type = validateProxyType(input['type']);
  const username = validateOptionalTrimmedString(input['username'], 'username');
  const password = validateOptionalPassword(input['password']);
  const displayName = validateOptionalTrimmedString(input['displayName'], 'displayName');

  return {
    host,
    port,
    type,
    username,
    password,
    displayName,
  };
}

/**
 * Converts an internal {@link ProxyRecord} into a safe {@link MaskedProxyRecord}
 * that omits `password` completely and exposes only `hasPassword: boolean`.
 */
export function maskProxy(
  record: ProxyRecord,
  assignedAccountCount?: number,
): MaskedProxyRecord {
  const masked: MaskedProxyRecord = {
    id: record.id,
    displayName: record.displayName,
    type: record.type,
    host: record.host,
    port: record.port,
    username: record.username,
    hasPassword: record.password !== null && record.password.length > 0,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastTest: record.lastTest === null ? null : { ...record.lastTest },
    ...(assignedAccountCount !== undefined ? { assignedAccountCount } : {}),
  };
  return masked;
}

/**
 * Builds the canonical case-insensitive deduplication key for an HTTP proxy
 * (`<lowercaseHost>:<port>:<username>`).
 */
export function buildProxyDedupeKey(
  host: string,
  port: number,
  username: string | null,
): string {
  return `${host.toLowerCase()}:${port}:${username ?? ''}`;
}
