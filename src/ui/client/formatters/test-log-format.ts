import type {
  MaskedAccountItem,
  MaskedProxyItem,
  TestLogItem,
} from '../api-client.ts';
import { escapeHtml, sanitizeDisplayText } from '../dom-utils.ts';

const BROAD_API_KEY_PATTERN = /\bm2a_[A-Za-z0-9_-]+\b/g;
const INLINE_PASSWORD_PATTERN =
  /\b(password|passwd|pwd|proxy_password|proxyPassword)\s*[:=]\s*([^\s;,'"]+)/gi;
const SENSITIVE_HEADER_PATTERN =
  /\b(Cookie|Authorization|Proxy-Authorization)\s*:\s*([^\r\n;]+)/gi;

const DEFAULT_VIDEO_REGION_BLOCKED_GUIDANCE =
  'Tài khoản đã tự động tắt do bị chặn khu vực (region-blocked). Vui lòng gắn proxy phù hợp (ví dụ proxy US) và bật lại tài khoản.';

const DEFAULT_COOKIE_REGION_BLOCKED_GUIDANCE =
  'Cookie còn sống nhưng IP hiện tại bị chặn khu vực (region-blocked). Vui lòng gắn proxy phù hợp (ví dụ proxy US) cho tài khoản này.';

const AUTO_DISABLED_MESSAGE_PATTERN = /(?:tự\s*động\s*tắt|auto[-_\s]?disabled)/i;
const COOKIE_DEAD_PATTERN = /(?:session_expired|hết\s*hạn|expired|invalid|dead)/i;

/** Lookup maps allowing Test Log entries to display account labels and named proxy context. */
export interface TestLogDisplayContext {
  readonly accountsById?: ReadonlyMap<string, MaskedAccountItem>;
  readonly proxiesById?: ReadonlyMap<string, MaskedProxyItem>;
}

/** Semantic visual classification metadata derived from a {@link TestLogItem}. */
export interface FormattedTestLogClassification {
  readonly badgeClass: 'badge--ok' | 'badge--warn' | 'badge--error' | 'badge--muted';
  readonly badgeLabel: string;
  readonly durationText: string;
  readonly cookieAliveWarning: boolean;
  readonly autoDisabled: boolean;
  readonly showProxyAccountQuickLinks: boolean;
  readonly guidanceText: string | null;
}

/**
 * Redacts raw Muse cookies, `m2a_` API keys, Bearer tokens, URL credentials, inline passwords,
 * and sensitive header values before displaying or searching test log text.
 */
export function sanitizeTestLogText(value: string): string {
  return sanitizeDisplayText(value)
    .replace(BROAD_API_KEY_PATTERN, '[REDACTED]')
    .replace(INLINE_PASSWORD_PATTERN, '$1=[REDACTED]')
    .replace(SENSITIVE_HEADER_PATTERN, '$1: [REDACTED]');
}

/**
 * Redacts secrets and escapes HTML entities in one step for safe test-log HTML rendering.
 */
export function escapeSafeTestLogText(value: string): string {
  return escapeHtml(sanitizeTestLogText(value));
}

/**
 * Formats an elapsed duration in milliseconds using tabular-friendly units:
 * sub-second values as `<N>ms` (e.g., `812ms`) and `>= 1000ms` as `~<S>s` / `~<S.d>s`
 * matching the reference screen (`~19.2s`, `~63s`, `~69.1s`).
 */
export function formatTestDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return '0ms';
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  const roundedTenths = Math.round(durationMs / 100) / 10;
  const formattedSeconds = Number.isInteger(roundedTenths)
    ? String(roundedTenths)
    : roundedTenths.toFixed(1);
  return `~${formattedSeconds}s`;
}

/**
 * Formats a {@link TestLogItem.testType} into its concise Vietnamese operator label.
 */
export function formatTestTypeLabel(testType: TestLogItem['testType']): string {
  switch (testType) {
    case 'cookie':
      return 'Test cookie';
    case 'video':
      return 'Test video';
    case 'proxy':
      return 'Test proxy';
  }
}

/**
 * Formats the target account display label for a test log entry (never exposing cookies).
 */
export function formatTestLogAccount(
  entry: TestLogItem,
  context: TestLogDisplayContext = {},
): string {
  if (entry.accountId === null || entry.accountId.trim().length === 0) {
    return '—';
  }
  const account = context.accountsById?.get(entry.accountId);
  if (account !== undefined && account.label.trim().length > 0) {
    return `${sanitizeTestLogText(account.label.trim())} (${sanitizeTestLogText(entry.accountId)})`;
  }
  return sanitizeTestLogText(entry.accountId);
}

/**
 * Formats the network route context for a test log entry (`Không dùng (trực tiếp)` for direct,
 * or named proxy with country code and HTTP proxy indicator for proxied runs).
 */
export function formatTestLogRoute(
  entry: TestLogItem,
  context: TestLogDisplayContext = {},
): string {
  if (entry.route === 'direct') {
    return 'Không dùng (trực tiếp)';
  }

  const proxy =
    entry.proxyId !== null ? context.proxiesById?.get(entry.proxyId) : undefined;
  if (proxy !== undefined) {
    const rawName =
      proxy.displayName !== null && proxy.displayName.trim().length > 0
        ? proxy.displayName.trim()
        : `${proxy.host}:${proxy.port}`;
    const countryCode = proxy.lastTest?.countryCode;
    const countrySuffix =
      countryCode !== null && countryCode !== undefined && countryCode.trim().length > 0
        ? ` (${countryCode.trim().toUpperCase()})`
        : '';
    return `${sanitizeTestLogText(rawName)}${countrySuffix} · ${proxy.type} proxy`;
  }

  if (entry.proxyId !== null && entry.proxyId.trim().length > 0) {
    return `HTTP proxy (${sanitizeTestLogText(entry.proxyId.trim())})`;
  }
  return 'HTTP proxy';
}

/**
 * Formats an ISO timestamp string into a compact UTC/tabular timestamp for scanning.
 */
export function formatTestLogTimestamp(isoString: string): string {
  const trimmed = isoString.trim();
  if (trimmed.length === 0) {
    return '—';
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    return sanitizeTestLogText(trimmed);
  }
  return new Date(parsed).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

/**
 * Classifies a {@link TestLogItem} into semantic badges, elapsed duration display,
 * cookie alive+region-blocked warning state, video auto-disable indicator, and
 * actionable Vietnamese guidance with quick-nav link triggers.
 */
export function classifyTestLogEntry(entry: TestLogItem): FormattedTestLogClassification {
  const durationText = formatTestDuration(entry.durationMs);
  const sanitizedGuidance =
    entry.guidance !== null && entry.guidance.trim().length > 0
      ? sanitizeTestLogText(entry.guidance.trim())
      : null;

  switch (entry.classification) {
    case 'ok':
      return {
        badgeClass: 'badge--ok',
        badgeLabel: 'OK',
        durationText,
        cookieAliveWarning: false,
        autoDisabled: false,
        showProxyAccountQuickLinks: false,
        guidanceText: sanitizedGuidance,
      };
    case 'region_blocked': {
      const isVideoRegionBlocked = entry.testType === 'video';
      const isCookieAliveWarning =
        entry.testType === 'cookie' && !COOKIE_DEAD_PATTERN.test(entry.message);
      const autoDisabled =
        isVideoRegionBlocked ||
        AUTO_DISABLED_MESSAGE_PATTERN.test(entry.message) ||
        (sanitizedGuidance !== null && AUTO_DISABLED_MESSAGE_PATTERN.test(sanitizedGuidance));
      const guidanceText =
        sanitizedGuidance ??
        (isVideoRegionBlocked
          ? DEFAULT_VIDEO_REGION_BLOCKED_GUIDANCE
          : DEFAULT_COOKIE_REGION_BLOCKED_GUIDANCE);

      return {
        badgeClass: 'badge--warn',
        badgeLabel: 'region-blocked',
        durationText,
        cookieAliveWarning: isCookieAliveWarning,
        autoDisabled,
        showProxyAccountQuickLinks: true,
        guidanceText,
      };
    }
    case 'session_expired':
      return {
        badgeClass: 'badge--error',
        badgeLabel: 'Hết phiên',
        durationText,
        cookieAliveWarning: false,
        autoDisabled: false,
        showProxyAccountQuickLinks: false,
        guidanceText: sanitizedGuidance,
      };
    case 'failed':
      return {
        badgeClass: 'badge--error',
        badgeLabel: 'Thất bại',
        durationText,
        cookieAliveWarning: false,
        autoDisabled: false,
        showProxyAccountQuickLinks: false,
        guidanceText: sanitizedGuidance,
      };
    case 'error':
      return {
        badgeClass: 'badge--error',
        badgeLabel: 'Lỗi',
        durationText,
        cookieAliveWarning: false,
        autoDisabled: false,
        showProxyAccountQuickLinks: false,
        guidanceText: sanitizedGuidance,
      };
  }
}
