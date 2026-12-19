import type { MaskedProxyItem, ProxyTestMetadata } from '../api-client.ts';
import { sanitizeDisplayText } from '../dom-utils.ts';

/** Semantic badge styling and formatted display summary for a proxy's latest connectivity test. */
export interface FormattedProxyTestResult {
  readonly status: 'ok' | 'failed' | 'untested';
  readonly badgeLabel: string;
  readonly badgeClass: 'badge--ok' | 'badge--error' | 'badge--muted';
  readonly summaryText: string;
}

/**
 * Formats a successful proxy connectivity test in the exact reference Muse Router format:
 * `<exitIp> - <countryCode> (<countryName>) - <latencyMs>ms`
 * (for example: `172.111.171.94 - US (United States) - 812ms`).
 */
export function formatProxySuccessSummary(lastTest: ProxyTestMetadata): string {
  const exitIp =
    lastTest.exitIp !== null && lastTest.exitIp.trim().length > 0
      ? lastTest.exitIp.trim()
      : '—';
  const countryCode =
    lastTest.countryCode !== null && lastTest.countryCode.trim().length > 0
      ? lastTest.countryCode.trim().toUpperCase()
      : '';
  const countryName =
    lastTest.countryName !== null && lastTest.countryName.trim().length > 0
      ? lastTest.countryName.trim()
      : '';
  const latencyText =
    lastTest.latencyMs !== null && Number.isFinite(lastTest.latencyMs)
      ? `${Math.max(0, Math.round(lastTest.latencyMs))}ms`
      : '—';

  let locationPart = '';
  if (countryCode.length > 0 && countryName.length > 0) {
    locationPart = `${countryCode} (${countryName})`;
  } else if (countryCode.length > 0) {
    locationPart = countryCode;
  } else if (countryName.length > 0) {
    locationPart = countryName;
  }

  if (locationPart.length > 0) {
    return `${exitIp} - ${locationPart} - ${latencyText}`;
  }
  return `${exitIp} - ${latencyText}`;
}

/**
 * Formats a proxy's latest test metadata into a semantic status badge and sanitized summary text
 * (green OK with exact exit IP + country + latency format, red error with concise diagnostic,
 * or muted untested indicator). Never leaks proxy passwords.
 */
export function formatProxyTestResult(
  lastTest: ProxyTestMetadata | null,
): FormattedProxyTestResult {
  if (lastTest === null || lastTest.status === 'untested') {
    return {
      status: 'untested',
      badgeLabel: 'Chưa test',
      badgeClass: 'badge--muted',
      summaryText: 'Chưa kiểm tra kết nối',
    };
  }

  if (lastTest.status === 'ok') {
    return {
      status: 'ok',
      badgeLabel: 'OK',
      badgeClass: 'badge--ok',
      summaryText: sanitizeDisplayText(formatProxySuccessSummary(lastTest)),
    };
  }

  const rawError =
    lastTest.error !== null && lastTest.error.trim().length > 0
      ? lastTest.error.trim()
      : 'Kết nối proxy thất bại';

  return {
    status: 'failed',
    badgeLabel: 'Lỗi',
    badgeClass: 'badge--error',
    summaryText: sanitizeDisplayText(rawError),
  };
}

/**
 * Formats a proxy's masked credential indicator for table display.
 * Never renders a plaintext proxy password.
 */
export function formatProxyCredentialDisplay(proxy: MaskedProxyItem): string {
  const username =
    proxy.username !== null && proxy.username.trim().length > 0 ? proxy.username.trim() : null;

  if (username !== null && proxy.hasPassword) {
    return `${sanitizeDisplayText(username)} / ••••••••`;
  }
  if (username !== null) {
    return sanitizeDisplayText(username);
  }
  if (proxy.hasPassword) {
    return '••••••••';
  }
  return 'Không xác thực';
}
