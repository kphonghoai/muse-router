import crypto from 'node:crypto';

import { DEFAULT_MUSE_NOISE_BASE_URL } from '../config.ts';
import {
  StationError,
  type StationErrorCode,
  agentNoMediaError,
  insufficientCreditsError,
  notFoundError,
  rateLimitedError,
  regionBlockedError,
  sessionExpiredError,
  upstreamIntegrityCheckFailedError,
  upstreamPolicyBlockError,
  validationError,
  vmSuspendedError,
  vmUnreachableAfterWakeError,
} from '../errors/station-error.ts';
import { REDACTED_VALUE, SecretRedactor } from '../logger.ts';
import {
  extractCookieSecretValues,
  isLegacyDisallowedCookieName,
} from '../pool/cookie-parser.ts';
import {
  type AccountCookies,
  type AccountRecord,
  DEFAULT_PROXY_ID,
} from '../pool/types.ts';
import { type ResolvedEgressRoute, extractSlotKey } from '../proxy/egress-router.ts';
import type { EgressRouteId } from '../proxy/egress-status.ts';
import type { TransportResponse } from '../proxy/proxy-transport.ts';
import { isSocks5ProxyUrl } from '../proxy/socks5-client.ts';
import type { UpstreamVideoJob } from './upstream-client.ts';

/** Canonical desktop Chrome User-Agent matching the proven upstream transport headers. */
export const CHROME_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Default `Accept-Language` header for LA / US direct and unmapped routes. */
export const DEFAULT_ACCEPT_LANGUAGE = 'en-US,en;q=0.9';

/** Per-egress-route `Accept-Language` header mapping preventing cross-region locale leaks. */
export const ROUTE_ACCEPT_LANGUAGES: Readonly<Record<EgressRouteId, string>> = {
  direct: DEFAULT_ACCEPT_LANGUAGE,
  vancouver: 'en-US,en;q=0.9',
  tokyo: 'ja-JP,ja;q=0.9,en;q=0.8',
  singapore: 'en-SG,en;q=0.9',
};

const SOCKS5_PORT_TO_ROUTE_ID: Readonly<Record<number, EgressRouteId>> = {
  19002: 'vancouver',
  19003: 'tokyo',
  19004: 'singapore',
};

const SLOT_KEY_TO_ROUTE_ID: Readonly<Record<string, EgressRouteId>> = {
  MUSE04: 'vancouver',
  MUSE06: 'tokyo',
  MUSE07: 'singapore',
  MUSE09: 'singapore',
};

/** Input accepted when resolving an account's egress region `Accept-Language` header. */
export type RouteAcceptLanguageTarget =
  | Pick<AccountRecord, 'label' | 'proxyId'>
  | ResolvedEgressRoute;

/** Upstream Noise RPC session deletion method identifier isolated inside `MuseWireAdapter`. */
export const SESSION_DELETE_RPC_METHOD = '/api/session/delete';

/** Upstream Noise RPC session listing path isolated inside `MuseWireAdapter`. */
export const SESSION_LIST_RPC_PATH = '/api/session/list';

const WIRE_PATHS = {
  root: '/',
  session: '/api/session',
  sessionLive: '/api/session?vm_state=live',
  hatchToken: '/api/hatch/token',
} as const;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const DANGEROUS_PROPERTY_NAMES = new Set<string>(['__proto__', 'constructor', 'prototype']);

const SESSION_EXPIRED_CODES = new Set<string>([
  'session_expired',
  'unauthenticated',
  'unauthorized',
]);

const REGION_BLOCKED_CODES = new Set<string>([
  'region_blocked',
  'country_blocked',
  'geo_blocked',
]);

const POLICY_BLOCK_CODES = new Set<string>([
  'policy_block',
  'content_policy',
  'upstream_policy_block',
  'safety_refusal',
]);

const NO_MEDIA_CODES = new Set<string>(['no_media', 'agent_no_media']);

const INTEGRITY_FAILED_CODES = new Set<string>([
  'integrity_check_failed',
  'upstream_integrity_check_failed',
  'challenge_required',
]);

const SUSPENDED_VM_STATES = new Set<string>([
  'suspended',
  'asleep',
  'sleeping',
  'stopped',
  'hibernated',
  'paused',
  'inactive',
  'cold',
  'off',
  'down',
  'idle_suspended',
  'terminated',
]);

const WARMING_VM_STATES = new Set<string>([
  'provisioning',
  'starting',
  'warming',
  'warming_up',
  'pending',
  'pending_assignment',
  'booting',
  'resuming',
  'initializing',
]);

const REGION_TEXT_PATTERN =
  /\b(?:region|country|geo)[-_ ]?block(?:ed)?\b|\bnot available in your (?:country|region)\b|\bunavailable in your (?:country|region)\b|\baccess denied from your region\b/i;

const POLICY_TEXT_PATTERN =
  /\b(?:content policy|policy block|safety policy|safety refusal|blocked by policy)\b/i;

const SERVICE_BUSY_RE =
  /(?:\b50[234]\b|\boverload(?:ed)?\b|\btemporarily unavailable\b|\bservice unavailable\b|\b(?:service|server|backend)\b[^.\n]{0,40}\b(?:unavailable|down|busy|error)\b|quá tải|tạm thời không khả dụng|đang bận)/i;

const SERVICE_BUSY_EXCLUDE_RE =
  /(?:\bcountry\b|\bregion\b|\bpolicy\b|\bsafety\b|not allowed|\bquota\b|\bcredits?\b|limit reached|quốc gia|khu vực|chính sách|không được phép|hạn mức)/i;

/** Wire-level HTTP request descriptor produced by {@link MuseWireAdapter}. */
export interface MuseWireRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST' | 'DELETE';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** Non-secret media output references parsed from an upstream `muse-video` job payload. */
export interface MuseWireVideoOutput {
  readonly videoUrl?: string;
  readonly fileRef?: string;
  readonly urls?: readonly string[];
}

/**
 * Extended video job payload returned by {@link MuseUpstreamClient}.
 * Strictly assignable to {@link UpstreamVideoJob} while preserving optional non-secret output
 * references and a redacted diagnostic error message for job persistence and diagnostics.
 */
export interface MuseWireVideoJob extends UpstreamVideoJob {
  readonly output?: MuseWireVideoOutput;
  readonly errorMessage?: string;
}

/** Classification of a `GET /api/session?vm_state=live` response. */
export type MuseSessionClassification =
  | 'cookie_expired'
  | 'vm_suspended'
  | 'vm_warming'
  | 'vm_awake'
  | 'transport_failure';

/** Parsed, vm_state/status-aware outcome returned by {@link MuseWireAdapter.parseSessionResponse}. */
export interface MuseSessionFetchOutcome {
  readonly kind: MuseSessionClassification;
  readonly vmId: string | null;
  readonly endpointUrl: string | null;
  readonly vmState: string | null;
  readonly status: string | null;
  readonly regionBlocked: boolean;
  readonly plan: string | null;
  readonly tokenCredit: number | null;
  readonly errorCode?: StationErrorCode;
  readonly message?: string;
  readonly rotatedCookies?: AccountCookies;
}

/** Parsed result returned by {@link MuseWireAdapter.parseTokenMintResponse}. */
export interface MuseTokenMintResult {
  readonly token: string;
  readonly notaryToken: string | null;
  readonly rotatedCookies?: AccountCookies;
}

/** Parsed credentials optionally extracted from SSR HTML / Next.js flight stream during page wake. */
export interface MuseSsrCredentials {
  readonly vmId: string;
  readonly authToken: string;
  readonly notaryToken: string | null;
  readonly gatewayUrl: string | null;
  readonly wsUrl: string;
}

/** Parsed result returned by {@link MuseWireAdapter.parsePingSessionResponse}. */
export interface MuseSessionPingWireResult {
  readonly status: 'ok' | 'session_expired' | 'error';
  readonly sessionKind: MuseSessionClassification;
  readonly vmId?: string | null;
  readonly endpointUrl?: string | null;
  readonly vmState?: string | null;
  readonly regionBlocked?: boolean;
  readonly message?: string;
  readonly plan?: string | null;
  readonly tokenCredit?: number | null;
  readonly rotatedCookies?: AccountCookies;
}

/** Result returned by {@link mergeSetCookies}. */
export interface MergedSetCookieResult {
  readonly cookies: AccountCookies;
  readonly changed: boolean;
}

/** Construction options accepted by {@link MuseWireAdapter}. */
export interface MuseWireAdapterOptions {
  readonly baseUrl: string;
  readonly noiseBaseUrl?: string | null;
  readonly redactor?: SecretRedactor;
  readonly clock?: () => Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (trimmed.length === 0) {
    throw validationError('museBaseUrl must be a non-empty http:// or https:// URL', {
      param: 'museBaseUrl',
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw validationError('Invalid museBaseUrl; expected a valid http:// or https:// URL', {
      param: 'museBaseUrl',
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw validationError('Invalid museBaseUrl; only http:// and https:// protocols are supported', {
      param: 'museBaseUrl',
    });
  }
  return trimmed.replace(/\/+$/, '');
}

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase();
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1' || clean === '[::1]';
}

function assertValidCookieValue(name: string, value: string): string {
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw validationError(`Cookie "${name}" contains disallowed control characters`, {
      param: name,
    });
  }
  return value;
}

/**
 * Detects transient upstream media backend overload responses (502/503/504 / overloaded prose)
 * while explicitly excluding region, policy, safety, and quota refusals.
 */
export function isServiceBusyText(text: string): boolean {
  const clean = text.slice(0, 2000);
  if (clean.length === 0 || SERVICE_BUSY_EXCLUDE_RE.test(clean)) {
    return false;
  }
  return SERVICE_BUSY_RE.test(clean);
}

/**
 * Assembles an RFC 6265 `Cookie` header from persisted Muse account cookies in
 * deterministic order (`hatch_sess`, `hatch_vml`, `hatch_gw`, `hatch_native_auth_device`),
 * followed by any other preserved jar cookies in their stored order with no duplicates.
 * Rejects missing/blank `hatch_sess` or any CR/LF/ASCII control character without echoing values.
 */
export function buildCookieHeader(cookies: AccountCookies): string {
  const rawSess = cookies.hatch_sess;
  if (typeof rawSess !== 'string' || rawSess.trim().length === 0) {
    throw validationError('Account cookie "hatch_sess" is required', {
      param: 'hatch_sess',
    });
  }
  const emittedNames = new Set<string>(['hatch_sess']);
  const parts: string[] = [`hatch_sess=${assertValidCookieValue('hatch_sess', rawSess)}`];

  const optionalPairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ['hatch_vml', cookies.hatch_vml],
    ['hatch_gw', cookies.hatch_gw],
    ['hatch_native_auth_device', cookies.hatch_native_auth_device],
  ];

  for (const [name, value] of optionalPairs) {
    emittedNames.add(name);
    if (value !== undefined && value.length > 0) {
      parts.push(`${name}=${assertValidCookieValue(name, value)}`);
    }
  }

  for (const [name, value] of Object.entries(cookies)) {
    if (emittedNames.has(name) || isLegacyDisallowedCookieName(name)) {
      continue;
    }
    if (typeof value !== 'string' || value.length === 0) {
      continue;
    }
    if (name.trim().length === 0 || CONTROL_CHAR_PATTERN.test(name)) {
      throw validationError('Cookie name contains disallowed control characters', {
        param: 'cookies',
      });
    }
    emittedNames.add(name);
    parts.push(`${name}=${assertValidCookieValue(name, value)}`);
  }

  return parts.join('; ');
}

/**
 * Merges upstream `Set-Cookie` headers into an existing {@link AccountCookies} jar.
 * Mirrors the proven rotation semantics: ignores `Max-Age=0` and empty-value deletions so a
 * delete + fresh value pair in the same response never drops `hatch_sess` or other active cookies.
 */
export function mergeSetCookies(
  existing: AccountCookies,
  setCookieHeaders: string | readonly string[] | undefined,
): MergedSetCookieResult {
  if (setCookieHeaders === undefined) {
    return { cookies: existing, changed: false };
  }
  const headerList = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
  if (headerList.length === 0) {
    return { cookies: existing, changed: false };
  }

  const nextJar: { hatch_sess: string; [cookieName: string]: string | undefined } = {
    hatch_sess: existing.hatch_sess,
  };
  for (const [key, value] of Object.entries(existing)) {
    if (
      key === 'hatch_sess' ||
      DANGEROUS_PROPERTY_NAMES.has(key) ||
      isLegacyDisallowedCookieName(key)
    ) {
      continue;
    }
    if (typeof value === 'string' && value.length > 0) {
      nextJar[key] = value;
    }
  }

  let changed = false;
  for (const rawHeader of headerList) {
    if (typeof rawHeader !== 'string' || rawHeader.trim().length === 0) {
      continue;
    }
    const [kv, ...attrs] = rawHeader.split(';');
    if (kv === undefined) {
      continue;
    }
    const eqIndex = kv.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = kv.slice(0, eqIndex).trim();
    const value = kv.slice(eqIndex + 1).trim();
    if (
      name.length === 0 ||
      DANGEROUS_PROPERTY_NAMES.has(name) ||
      isLegacyDisallowedCookieName(name) ||
      CONTROL_CHAR_PATTERN.test(name) ||
      CONTROL_CHAR_PATTERN.test(value)
    ) {
      continue;
    }

    const isDelete = value.length === 0 || attrs.some((attr) => /max-age\s*=\s*0\b/i.test(attr));
    if (isDelete) {
      continue;
    }

    if (nextJar[name] !== value) {
      nextJar[name] = value;
      changed = true;
    }
  }

  if (!changed) {
    return { cookies: existing, changed: false };
  }

  return {
    cookies: nextJar,
    changed: true,
  };
}

function scrubMessage(
  rawMessage: string,
  redactor: SecretRedactor,
  cookies?: AccountCookies,
): string {
  let scrubbed = redactor.redactString(rawMessage);
  if (cookies !== undefined) {
    const cookieValues = extractCookieSecretValues(cookies).sort(
      (left, right) => right.length - left.length,
    );

    for (const secret of cookieValues) {
      scrubbed = scrubbed.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED_VALUE);
    }
  }
  return scrubbed;
}

function parseJsonBody(
  body: Buffer,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false } {
  const text = body.toString('utf8').trim();
  if (text.length === 0) {
    return { ok: false };
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function extractErrorFields(
  parsed: unknown,
  rawText: string,
): { readonly code: string | undefined; readonly message: string } {
  if (isRecord(parsed)) {
    const nestedError = isRecord(parsed['error']) ? parsed['error'] : undefined;
    const rawCode =
      (nestedError !== undefined && typeof nestedError['code'] === 'string'
        ? nestedError['code']
        : undefined) ??
      (typeof parsed['code'] === 'string' ? parsed['code'] : undefined);
    const rawMessage =
      (nestedError !== undefined && typeof nestedError['message'] === 'string'
        ? nestedError['message']
        : undefined) ??
      (typeof parsed['message'] === 'string' ? parsed['message'] : undefined) ??
      rawText;

    return {
      code: rawCode?.trim().toLowerCase(),
      message: rawMessage.trim(),
    };
  }
  return {
    code: undefined,
    message: rawText.trim(),
  };
}

function createGenericUpstreamError(message: string): StationError {
  return new StationError('internal_error', message, {
    statusCode: 502,
    errorType: 'upstream_error',
  });
}

function classifyErrorCodeToken(
  code: string | undefined,
  rawMessage: string,
  statusCode: number,
): StationErrorCode | 'generic_upstream' {
  if (statusCode === 401 || (code !== undefined && SESSION_EXPIRED_CODES.has(code))) {
    return 'session_expired';
  }
  if (code === 'vm_suspended') {
    return 'vm_suspended';
  }
  if (code === 'vm_unreachable_after_wake') {
    return 'vm_unreachable_after_wake';
  }
  if (
    statusCode === 451 ||
    (code !== undefined && REGION_BLOCKED_CODES.has(code)) ||
    (statusCode === 403 && REGION_TEXT_PATTERN.test(rawMessage))
  ) {
    return 'region_blocked';
  }
  if (
    (code !== undefined && POLICY_BLOCK_CODES.has(code)) ||
    ((statusCode === 400 || statusCode === 403 || statusCode === 422 || statusCode === 502) &&
      POLICY_TEXT_PATTERN.test(rawMessage))
  ) {
    return 'upstream_policy_block';
  }
  if (code !== undefined && NO_MEDIA_CODES.has(code)) {
    return 'agent_no_media';
  }
  if (code !== undefined && INTEGRITY_FAILED_CODES.has(code)) {
    return 'upstream_integrity_check_failed';
  }
  if (statusCode === 402 || code === 'insufficient_credits') {
    return 'insufficient_credits';
  }
  if (statusCode === 404 || code === 'not_found') {
    return 'not_found';
  }
  if (statusCode === 429 || code === 'rate_limited') {
    return 'rate_limited';
  }
  return 'generic_upstream';
}

function buildClassifiedError(
  classification: StationErrorCode | 'generic_upstream',
  safeMessage: string,
): StationError {
  switch (classification) {
    case 'session_expired':
      return sessionExpiredError(safeMessage);
    case 'region_blocked':
      return regionBlockedError(safeMessage);
    case 'upstream_policy_block':
      return upstreamPolicyBlockError(safeMessage);
    case 'agent_no_media':
      return agentNoMediaError(safeMessage);
    case 'upstream_integrity_check_failed':
      return upstreamIntegrityCheckFailedError(safeMessage);
    case 'insufficient_credits':
      return insufficientCreditsError(safeMessage);
    case 'not_found':
      return notFoundError(safeMessage);
    case 'rate_limited':
      return rateLimitedError(safeMessage);
    case 'vm_suspended':
      return vmSuspendedError(safeMessage);
    case 'vm_unreachable_after_wake':
      return vmUnreachableAfterWakeError(safeMessage);
    default:
      return createGenericUpstreamError(safeMessage);
  }
}

function readOptionalNonEmptyString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function extractFirstVmRecord(payload: Record<string, unknown>): Record<string, unknown> | null {
  const vms = payload['vms'];
  if (!Array.isArray(vms) || vms.length === 0) {
    return null;
  }
  const first = vms[0];
  return isRecord(first) ? first : null;
}

/**
 * Extracts optional Noise credentials embedded in SSR HTML or Next.js RSC flight chunks
 * (or `window.__HATCH_GATEWAY_INIT__`), mirroring the proven fallback parser.
 */
export function extractSsrCredentials(
  html: string,
  noiseBaseUrl: string,
): MuseSsrCredentials | null {
  if (html.trim().length === 0) {
    return null;
  }

  const authMatch =
    /authToken[\\]*"\s*:\s*[\\]*"([a-zA-Z0-9_\-.:]+)[\\]*"/i.exec(html) ??
    /auth_token[\\]*"\s*:\s*[\\]*"([a-zA-Z0-9_\-.:]+)[\\]*"/i.exec(html) ??
    /auth_token=([a-zA-Z0-9_\-.:]+)/i.exec(html);

  const authToken = authMatch?.[1];
  if (authToken === undefined || authToken.length === 0 || authToken === 'null') {
    return null;
  }

  const vmMatch =
    /vmName[\\]*"\s*:\s*[\\]*"([a-zA-Z0-9_-]+)[\\]*"/i.exec(html) ??
    /vm_id[\\]*"\s*:\s*[\\]*"([a-zA-Z0-9_-]+)[\\]*"/i.exec(html) ??
    /vm_id=([a-zA-Z0-9_-]+)/i.exec(html);

  const notaryMatch =
    /noiseNotaryToken[\\]*"\s*:\s*[\\]*"([a-zA-Z0-9_\-.:]+)[\\]*"/i.exec(html) ??
    /notary_token=([a-zA-Z0-9_\-.:]+)/i.exec(html);

  const gatewayMatch = /gatewayUrl[\\]*"\s*:\s*[\\]*"([^"\\]+)[\\]*"/i.exec(html);

  let vmId = vmMatch?.[1] ?? null;
  const gatewayUrl = gatewayMatch?.[1]?.replace(/\\\//g, '/') ?? null;
  if (vmId === null && gatewayUrl !== null) {
    try {
      vmId = new URL(gatewayUrl).hostname.split('.')[0] ?? null;
    } catch {
      vmId = null;
    }
  }

  if (vmId === null || vmId.length === 0) {
    return null;
  }

  const notaryCandidate = notaryMatch?.[1];
  const notaryToken =
    notaryCandidate !== undefined && notaryCandidate.length > 0 && notaryCandidate !== 'null'
      ? notaryCandidate
      : null;

  const requestId = crypto.randomUUID();
  let wsUrl = `${noiseBaseUrl}?vm_id=${encodeURIComponent(vmId)}&auth_token=${encodeURIComponent(authToken)}&app_id=hatch-web&request_id=${encodeURIComponent(requestId)}`;
  if (notaryToken !== null) {
    wsUrl += `&notary_token=${encodeURIComponent(notaryToken)}`;
  }

  return {
    vmId,
    authToken,
    notaryToken,
    gatewayUrl,
    wsUrl,
  };
}

function extractSocks5Port(proxyId: string): number | null {
  if (!isSocks5ProxyUrl(proxyId)) {
    return null;
  }
  try {
    const parsed = new URL(proxyId.trim());
    if (parsed.port.length === 0) {
      return null;
    }
    const port = Number.parseInt(parsed.port, 10);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the canonical egress region identifier (`direct`, `vancouver`, `tokyo`, `singapore`)
 * from an account record or a {@link ResolvedEgressRoute}.
 * Explicit SOCKS5 wireproxy port (`19002`/`19003`/`19004`) takes precedence over slot-label hints
 * so rerouted accounts always use their actual exit region's locale.
 */
export function resolveEgressRegionId(target?: RouteAcceptLanguageTarget): EgressRouteId {
  if (target === undefined) {
    return 'direct';
  }

  let proxyId: string;
  let socksPort: number | null;
  let slotKey: string | null;
  let isHttpProxy = false;

  if ('mode' in target) {
    proxyId = target.proxyId;
    socksPort = target.socksTarget?.port ?? extractSocks5Port(proxyId);
    slotKey = target.slotKey;
    isHttpProxy = target.mode === 'http_proxy';
  } else {
    proxyId = target.proxyId.trim();
    socksPort = extractSocks5Port(proxyId);
    slotKey = extractSlotKey(target.label);
    isHttpProxy =
      proxyId.length > 0 && proxyId !== DEFAULT_PROXY_ID && !isSocks5ProxyUrl(proxyId);
  }

  if (socksPort !== null) {
    const byPort = SOCKS5_PORT_TO_ROUTE_ID[socksPort];
    if (byPort !== undefined) {
      return byPort;
    }
  }

  if (!isHttpProxy && slotKey !== null) {
    const bySlot = SLOT_KEY_TO_ROUTE_ID[slotKey];
    if (bySlot !== undefined) {
      return bySlot;
    }
  }

  return 'direct';
}

/** Resolves the upstream `Accept-Language` header value matching an account's egress route. */
export function resolveAcceptLanguage(target?: RouteAcceptLanguageTarget): string {
  return ROUTE_ACCEPT_LANGUAGES[resolveEgressRegionId(target)];
}

/**
 * Strict wire-format isolation boundary for real upstream `muse.ai` HTTP session/token/wake
 * interactions and Noise WebSocket URL derivation.
 */
export class MuseWireAdapter {
  readonly baseUrl: string;
  readonly origin: string;
  readonly noiseBaseUrl: string;
  private readonly redactor: SecretRedactor;
  private readonly clock: () => Date;

  constructor(options: MuseWireAdapterOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    const parsedBase = new URL(this.baseUrl);
    this.origin = parsedBase.origin;
    if (options.noiseBaseUrl !== undefined && options.noiseBaseUrl !== null) {
      this.noiseBaseUrl = options.noiseBaseUrl.replace(/\/+$/, '');
    } else if (isLoopbackHost(parsedBase.hostname)) {
      const wsProto = parsedBase.protocol === 'https:' ? 'wss:' : 'ws:';
      this.noiseBaseUrl = `${wsProto}//${parsedBase.host}/v1/noise`;
    } else {
      this.noiseBaseUrl = DEFAULT_MUSE_NOISE_BASE_URL;
    }
    this.redactor = options.redactor ?? new SecretRedactor();
    this.clock = options.clock ?? (() => new Date());
  }

  /** Resolves the route-matched `Accept-Language` header value for an account or resolved route. */
  resolveAcceptLanguage(routeTarget?: RouteAcceptLanguageTarget): string {
    return resolveAcceptLanguage(routeTarget);
  }

  /** Builds the exact Chrome browser REST/CORS header set used for `/api/session` and `/api/hatch/token`. */
  buildBrowserRestHeaders(
    cookies: AccountCookies,
    extraHeaders?: Readonly<Record<string, string>>,
    routeTarget?: RouteAcceptLanguageTarget,
  ): Readonly<Record<string, string>> {
    return {
      cookie: buildCookieHeader(cookies),
      'user-agent': CHROME_USER_AGENT,
      accept: '*/*',
      'accept-language': this.resolveAcceptLanguage(routeTarget),
      origin: this.origin,
      referer: `${this.origin}/`,
      'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      ...(extraHeaders ?? {}),
    };
  }

  /** Builds the exact Chrome document-navigation header set used for page-load wake (`GET /`). */
  buildBrowserNavigationHeaders(
    cookies: AccountCookies,
    routeTarget?: RouteAcceptLanguageTarget,
  ): Readonly<Record<string, string>> {
    return {
      cookie: buildCookieHeader(cookies),
      'user-agent': CHROME_USER_AGENT,
      accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
      'accept-language': this.resolveAcceptLanguage(routeTarget),
      'cache-control': 'max-age=0',
      'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'none',
      'sec-fetch-user': '?1',
      'upgrade-insecure-requests': '1',
    };
  }

  /** Builds the WebSocket upgrade header set (`Origin`, `User-Agent`, `Accept-Language`) for Noise WSS connections. */
  buildNoiseWebSocketHeaders(routeTarget?: RouteAcceptLanguageTarget): Readonly<Record<string, string>> {
    return {
      Origin: this.origin,
      'User-Agent': CHROME_USER_AGENT,
      'Accept-Language': this.resolveAcceptLanguage(routeTarget),
    };
  }

  /** Builds upstream media CDN download headers (attaching `Cookie` only for same-origin URLs). */
  buildMediaDownloadHeaders(
    cookies: AccountCookies,
    includeCookie: boolean,
    routeTarget?: RouteAcceptLanguageTarget,
  ): Readonly<Record<string, string>> {
    return {
      'user-agent': CHROME_USER_AGENT,
      'accept-language': this.resolveAcceptLanguage(routeTarget),
      ...(includeCookie ? { cookie: buildCookieHeader(cookies) } : {}),
    };
  }

  /** Builds `GET /api/session?vm_state=live` (or bare `GET /api/session` when `live === false`). */
  buildSessionFetchRequest(
    cookies: AccountCookies,
    live = true,
    routeTarget?: RouteAcceptLanguageTarget,
  ): MuseWireRequest {
    const targetPath = live ? WIRE_PATHS.sessionLive : WIRE_PATHS.session;
    return {
      url: `${this.baseUrl}${targetPath}`,
      method: 'GET',
      headers: this.buildBrowserRestHeaders(cookies, undefined, routeTarget),
    };
  }

  /** Alias building the live session ping request (`GET /api/session?vm_state=live`) for an account. */
  buildPingSessionRequest(account: AccountRecord): MuseWireRequest {
    return this.buildSessionFetchRequest(account.cookies, true, account);
  }

  /** Builds the HTTP page-load wake navigation request (`GET /`). */
  buildPageWakeRequest(
    cookies: AccountCookies,
    routeTarget?: RouteAcceptLanguageTarget,
  ): MuseWireRequest {
    return {
      url: `${this.baseUrl}${WIRE_PATHS.root}`,
      method: 'GET',
      headers: this.buildBrowserNavigationHeaders(cookies, routeTarget),
    };
  }

  /** Builds `POST /api/hatch/token` with `{ vmAddress, vmName }`. */
  buildTokenMintRequest(
    cookies: AccountCookies,
    vmAddress: string,
    vmName: string,
    routeTarget?: RouteAcceptLanguageTarget,
  ): MuseWireRequest {
    return {
      url: `${this.baseUrl}${WIRE_PATHS.hatchToken}`,
      method: 'POST',
      headers: this.buildBrowserRestHeaders(
        cookies,
        {
          'content-type': 'application/json',
        },
        routeTarget,
      ),
      body: JSON.stringify({
        vmAddress,
        vmName,
      }),
    };
  }

  /**
   * Derives the Hatch Noise WebSocket URL with exact query parameters:
   * `vm_id`, `auth_token`, `app_id=hatch-web`, `request_id`, and optional `notary_token`.
   */
  buildNoiseWebSocketUrl(
    vmId: string,
    authToken: string,
    notaryToken?: string | null,
    requestId: string = crypto.randomUUID(),
  ): string {
    let url = `${this.noiseBaseUrl}?vm_id=${encodeURIComponent(vmId)}&auth_token=${encodeURIComponent(authToken)}&app_id=hatch-web&request_id=${encodeURIComponent(requestId)}`;
    if (notaryToken !== undefined && notaryToken !== null && notaryToken.length > 0) {
      url += `&notary_token=${encodeURIComponent(notaryToken)}`;
    }
    return url;
  }

  /**
   * Parses and validates a `GET /api/session?vm_state=live` response into one of:
   * - `cookie_expired` (HTTP 401 or unauthenticated error)
   * - `vm_suspended` (VM present/reported in a suspended/asleep/stopped state)
   * - `vm_warming` (VM still provisioning/starting)
   * - `vm_awake` (valid non-empty `vm_id` + `endpoint_url` in an awake/usable state)
   * - `transport_failure` (non-200 error, malformed JSON, or blind 200 missing `vm_id`/`endpoint_url`)
   */
  parseSessionResponse(
    response: TransportResponse,
    cookies?: AccountCookies,
  ): MuseSessionFetchOutcome {
    const mergedCookies =
      cookies !== undefined ? mergeSetCookies(cookies, response.headers['set-cookie']) : null;
    const rotatedCookies =
      mergedCookies !== null && mergedCookies.changed ? mergedCookies.cookies : undefined;

    if (response.statusCode === 401) {
      const classified = this.classifyErrorResponse(response, cookies);
      return {
        kind: 'cookie_expired',
        vmId: null,
        endpointUrl: null,
        vmState: null,
        status: null,
        regionBlocked: false,
        plan: null,
        tokenCredit: null,
        message: classified.message,
        ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
      };
    }

    if (response.statusCode !== 200) {
      const classified = this.classifyErrorResponse(response, cookies);
      if (classified.errorCode === 'session_expired') {
        return {
          kind: 'cookie_expired',
          vmId: null,
          endpointUrl: null,
          vmState: null,
          status: null,
          regionBlocked: false,
          plan: null,
          tokenCredit: null,
          message: classified.message,
          ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
        };
      }
      return {
        kind: 'transport_failure',
        vmId: null,
        endpointUrl: null,
        vmState: null,
        status: null,
        regionBlocked: classified.errorCode === 'region_blocked',
        plan: null,
        tokenCredit: null,
        errorCode: classified.errorCode,
        message: classified.message,
        ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
      };
    }

    const parsed = parseJsonBody(response.body);
    if (!parsed.ok || !isRecord(parsed.data)) {
      return {
        kind: 'transport_failure',
        vmId: null,
        endpointUrl: null,
        vmState: null,
        status: null,
        regionBlocked: false,
        plan: null,
        tokenCredit: null,
        message: 'Upstream session response returned malformed JSON',
        ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
      };
    }

    const payload = parsed.data;
    if (isRecord(payload['error']) || typeof payload['code'] === 'string') {
      const classified = this.classifyErrorResponse(response, cookies);
      if (classified.errorCode === 'session_expired') {
        return {
          kind: 'cookie_expired',
          vmId: null,
          endpointUrl: null,
          vmState: null,
          status: null,
          regionBlocked: false,
          plan: null,
          tokenCredit: null,
          message: classified.message,
          ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
        };
      }
      return {
        kind: 'transport_failure',
        vmId: null,
        endpointUrl: null,
        vmState: null,
        status: null,
        regionBlocked: classified.errorCode === 'region_blocked',
        plan: null,
        tokenCredit: null,
        errorCode: classified.errorCode,
        message: classified.message,
        ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
      };
    }

    if (payload['authenticated'] === false) {
      const rawMessage =
        typeof payload['message'] === 'string'
          ? payload['message']
          : 'Upstream account session is not authenticated';
      return {
        kind: 'cookie_expired',
        vmId: null,
        endpointUrl: null,
        vmState: null,
        status: null,
        regionBlocked: false,
        plan: null,
        tokenCredit: null,
        message: scrubMessage(rawMessage, this.redactor, cookies),
        ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
      };
    }

    const firstVm = extractFirstVmRecord(payload);
    const vmId =
      readOptionalNonEmptyString(payload, 'vm_id') ??
      readOptionalNonEmptyString(payload, 'vm_name') ??
      (firstVm !== null
        ? (readOptionalNonEmptyString(firstVm, 'vm_id') ??
          readOptionalNonEmptyString(firstVm, 'id'))
        : null);

    const endpointUrl =
      readOptionalNonEmptyString(payload, 'endpoint_url') ??
      (firstVm !== null ? readOptionalNonEmptyString(firstVm, 'endpoint_url') : null) ??
      (vmId !== null ? `wss://${vmId}.metaaivm.com/` : null);

    const rawVmState =
      readOptionalNonEmptyString(payload, 'vm_state') ??
      (firstVm !== null
        ? (readOptionalNonEmptyString(firstVm, 'vm_state') ??
          readOptionalNonEmptyString(firstVm, 'state'))
        : null);
    const vmState = rawVmState !== null ? rawVmState.toLowerCase() : null;

    const rawStatus =
      readOptionalNonEmptyString(payload, 'status') ??
      (firstVm !== null ? readOptionalNonEmptyString(firstVm, 'status') : null);
    const status = rawStatus !== null ? rawStatus.toLowerCase() : null;

    const regionBlocked = payload['regionBlocked'] === true;
    const plan = readOptionalNonEmptyString(payload, 'plan');
    const tokenCredit =
      typeof payload['tokenCredit'] === 'number' && Number.isFinite(payload['tokenCredit'])
        ? payload['tokenCredit']
        : null;

    if (
      (vmState !== null && SUSPENDED_VM_STATES.has(vmState)) ||
      (status !== null && SUSPENDED_VM_STATES.has(status))
    ) {
      return {
        kind: 'vm_suspended',
        vmId,
        endpointUrl,
        vmState,
        status,
        regionBlocked,
        plan,
        tokenCredit,
        message: `Upstream microVM is suspended (vm_state: ${vmState ?? 'unknown'}, status: ${status ?? 'unknown'})`,
        ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
      };
    }

    if (
      (vmState !== null && WARMING_VM_STATES.has(vmState)) ||
      (status !== null && WARMING_VM_STATES.has(status))
    ) {
      return {
        kind: 'vm_warming',
        vmId,
        endpointUrl,
        vmState,
        status,
        regionBlocked,
        plan,
        tokenCredit,
        message: `Upstream microVM is warming up (vm_state: ${vmState ?? 'none'}, status: ${status ?? 'pending_assignment'})`,
        ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
      };
    }

    if (vmId === null || endpointUrl === null) {
      return {
        kind: 'transport_failure',
        vmId,
        endpointUrl,
        vmState,
        status,
        regionBlocked,
        plan,
        tokenCredit,
        message: 'Upstream session response is missing required vm_id or endpoint_url',
        ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
      };
    }

    return {
      kind: 'vm_awake',
      vmId,
      endpointUrl,
      vmState,
      status,
      regionBlocked,
      plan,
      tokenCredit,
      ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
    };
  }

  /** Parses a `POST /api/hatch/token` response into `{ token, notaryToken, rotatedCookies }`. */
  parseTokenMintResponse(
    response: TransportResponse,
    cookies?: AccountCookies,
  ): MuseTokenMintResult {
    const mergedCookies =
      cookies !== undefined ? mergeSetCookies(cookies, response.headers['set-cookie']) : null;
    const rotatedCookies =
      mergedCookies !== null && mergedCookies.changed ? mergedCookies.cookies : undefined;

    if (response.statusCode !== 200) {
      throw this.classifyErrorResponse(response, cookies);
    }

    const parsed = parseJsonBody(response.body);
    if (!parsed.ok || !isRecord(parsed.data)) {
      throw createGenericUpstreamError('Upstream hatch token response returned malformed JSON');
    }

    const data = parsed.data;
    if (isRecord(data['error']) || typeof data['code'] === 'string') {
      throw this.classifyErrorResponse(response, cookies);
    }

    const token = readOptionalNonEmptyString(data, 'token');
    if (token === null) {
      throw createGenericUpstreamError('Upstream hatch token response is missing required "token"');
    }
    const notaryToken = readOptionalNonEmptyString(data, 'notary_token');

    return {
      token,
      notaryToken,
      ...(rotatedCookies !== undefined ? { rotatedCookies } : {}),
    };
  }

  /**
   * Adapts a `GET /api/session?vm_state=live` response into {@link MuseSessionPingWireResult}.
   * Rejects blind HTTP 200 responses that lack `vm_id`/`endpoint_url`, and distinguishes
   * `cookie_expired`, `vm_suspended`, `vm_warming`, `vm_awake`, and `transport_failure`.
   */
  parsePingSessionResponse(
    response: TransportResponse,
    cookies?: AccountCookies,
  ): MuseSessionPingWireResult {
    const outcome = this.parseSessionResponse(response, cookies);
    switch (outcome.kind) {
      case 'vm_awake':
        return {
          status: 'ok',
          sessionKind: outcome.kind,
          vmId: outcome.vmId,
          endpointUrl: outcome.endpointUrl,
          vmState: outcome.vmState,
          regionBlocked: outcome.regionBlocked,
          plan: outcome.plan,
          tokenCredit: outcome.tokenCredit,
          ...(outcome.rotatedCookies !== undefined ? { rotatedCookies: outcome.rotatedCookies } : {}),
        };
      case 'cookie_expired':
        return {
          status: 'session_expired',
          sessionKind: outcome.kind,
          message: outcome.message,
          ...(outcome.rotatedCookies !== undefined ? { rotatedCookies: outcome.rotatedCookies } : {}),
        };
      case 'vm_suspended':
      case 'vm_warming':
        return {
          status: 'error',
          sessionKind: outcome.kind,
          vmId: outcome.vmId,
          endpointUrl: outcome.endpointUrl,
          vmState: outcome.vmState,
          message: outcome.message,
          ...(outcome.rotatedCookies !== undefined ? { rotatedCookies: outcome.rotatedCookies } : {}),
        };
      case 'transport_failure':
        return {
          status: 'error',
          sessionKind: outcome.kind,
          ...(outcome.regionBlocked ? { regionBlocked: true } : {}),
          message: outcome.message,
          ...(outcome.rotatedCookies !== undefined ? { rotatedCookies: outcome.rotatedCookies } : {}),
        };
    }
  }

  /**
   * Classifies a non-success HTTP response (or error envelope) into a redacted FR-9 {@link StationError}.
   */
  classifyErrorResponse(response: TransportResponse, cookies?: AccountCookies): StationError {
    const rawText = response.body.toString('utf8');
    const parsed = parseJsonBody(response.body);
    const { code, message } = extractErrorFields(parsed.ok ? parsed.data : undefined, rawText);
    const fallbackMessage =
      message.length > 0 ? message : `Upstream request failed with HTTP ${response.statusCode}`;
    const safeMessage = scrubMessage(fallbackMessage, this.redactor, cookies);
    const classification = classifyErrorCodeToken(code, message, response.statusCode);
    return buildClassifiedError(classification, safeMessage);
  }

  /**
   * Classifies an RPC status + raw body string (from Noise `ApplicationResponse`) into a redacted
   * FR-9 {@link StationError}.
   */
  classifyNoiseError(statusCode: number, rawBody: string, cookies?: AccountCookies): StationError {
    const fakeResponse: TransportResponse = {
      statusCode,
      headers: {},
      body: Buffer.from(rawBody, 'utf8'),
      route: 'direct',
      proxyId: null,
    };
    return this.classifyErrorResponse(fakeResponse, cookies);
  }

  /**
   * Classifies plain assistant prose when no media was produced (distinguishing region block,
   * policy block, service overload, and generic `agent_no_media`).
   */
  classifyNoMediaText(
    kind: 'image' | 'video',
    text: string,
    cookies?: AccountCookies,
  ): StationError {
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, 300);
    const safeSnippet = scrubMessage(clean, this.redactor, cookies);
    if (REGION_TEXT_PATTERN.test(clean)) {
      return regionBlockedError(
        safeSnippet.length > 0
          ? safeSnippet
          : `Upstream ${kind} generation is blocked in this region`,
      );
    }
    if (POLICY_TEXT_PATTERN.test(clean)) {
      return upstreamPolicyBlockError(
        safeSnippet.length > 0
          ? safeSnippet
          : `Upstream ${kind} generation was refused by content policy`,
      );
    }
    if (isServiceBusyText(clean)) {
      return createGenericUpstreamError(
        `The upstream media service is temporarily busy (overload) and produced no ${kind}. ${safeSnippet}`.trim(),
      );
    }
    return agentNoMediaError(
      safeSnippet.length > 0
        ? `Upstream agent returned no ${kind}: ${safeSnippet}`
        : `Upstream agent returned no ${kind}`,
    );
  }

  /** Returns the current timestamp ISO string from the injected clock. */
  nowIso(): string {
    return this.clock().toISOString();
  }
}
