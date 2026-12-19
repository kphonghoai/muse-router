import type { MaskedAccountItem, VideoJobItem } from '../api-client.ts';
import { escapeHtml, sanitizeDisplayText } from '../dom-utils.ts';

const BROAD_API_KEY_PATTERN = /\bm2a_[A-Za-z0-9_-]+\b/g;
const INLINE_PASSWORD_PATTERN =
  /\b(password|passwd|pwd|proxy_password|proxyPassword)\s*[:=]\s*([^\s;,'"]+)/gi;
const SENSITIVE_HEADER_PATTERN =
  /\b(Cookie|Authorization|Proxy-Authorization)\s*:\s*([^\r\n;]+)/gi;

/** Lookup maps allowing Job entries to display human-readable account labels. */
export interface JobDisplayContext {
  readonly accountsById?: ReadonlyMap<string, MaskedAccountItem>;
}

/** Semantic visual metadata derived from a {@link VideoJobItem} status. */
export interface FormattedJobStatus {
  readonly badgeClass: 'badge--ok' | 'badge--warn' | 'badge--error' | 'badge--muted';
  readonly badgeLabel: string;
  readonly entryVariantClass: 'job-entry job-entry--ok' | 'job-entry job-entry--warn' | 'job-entry job-entry--error';
}

/**
 * Redacts raw Muse cookies, `m2a_` API keys, Bearer tokens, URL credentials, inline passwords,
 * and sensitive header values before displaying or searching job text. Job error messages are
 * upstream agent replies persisted by the station, so they get the same hygiene as test logs.
 */
export function sanitizeJobText(value: string): string {
  return sanitizeDisplayText(value)
    .replace(BROAD_API_KEY_PATTERN, '[REDACTED]')
    .replace(INLINE_PASSWORD_PATTERN, '$1=[REDACTED]')
    .replace(SENSITIVE_HEADER_PATTERN, '$1: [REDACTED]');
}

/**
 * Redacts secrets and escapes HTML entities in one step for safe job HTML rendering.
 */
export function escapeSafeJobText(value: string): string {
  return escapeHtml(sanitizeJobText(value));
}

/**
 * Formats an ISO timestamp string into a compact UTC/tabular timestamp for scanning,
 * mirroring the `Nhật ký Test` timestamp presentation.
 */
export function formatJobTimestamp(isoString: string | null): string {
  if (isoString === null) {
    return '—';
  }
  const trimmed = isoString.trim();
  if (trimmed.length === 0) {
    return '—';
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    return sanitizeJobText(trimmed);
  }
  return new Date(parsed).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

/**
 * Formats the wall-clock runtime of a job (created → completed/updated) using the same
 * tabular units as the test-log duration display (`812ms`, `~19.2s`, `~63s`).
 */
export function formatJobDuration(job: VideoJobItem): string {
  const start = Date.parse(job.createdAt);
  const end = Date.parse(job.completedAt ?? job.updatedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return '—';
  }
  const durationMs = end - start;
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
 * Formats the owning account for a job: the server-joined `accountLabel` wins, then the
 * client-side account map, then the raw account id (never exposing cookies).
 */
export function formatJobAccount(
  job: VideoJobItem,
  context: JobDisplayContext = {},
): string {
  if (job.accountLabel !== null && job.accountLabel.trim().length > 0) {
    return `${sanitizeJobText(job.accountLabel.trim())} (${sanitizeJobText(job.accountId)})`;
  }
  const account = context.accountsById?.get(job.accountId);
  if (account !== undefined && account.label.trim().length > 0) {
    return `${sanitizeJobText(account.label.trim())} (${sanitizeJobText(job.accountId)})`;
  }
  if (
    job.accountLabelSnapshot !== undefined &&
    job.accountLabelSnapshot !== null &&
    job.accountLabelSnapshot.trim().length > 0
  ) {
    return `${sanitizeJobText(job.accountLabelSnapshot.trim())} (${sanitizeJobText(job.accountId)})`;
  }
  return sanitizeJobText(job.accountId);
}

/**
 * Classifies a {@link VideoJobItem} status into its Vietnamese operator badge and
 * entry-card accent variant.
 */
export function classifyJobStatus(job: VideoJobItem): FormattedJobStatus {
  switch (job.status) {
    case 'completed':
      return {
        badgeClass: 'badge--ok',
        badgeLabel: 'Hoàn thành',
        entryVariantClass: 'job-entry job-entry--ok',
      };
    case 'failed':
      return {
        badgeClass: 'badge--error',
        badgeLabel: 'Thất bại',
        entryVariantClass: 'job-entry job-entry--error',
      };
    case 'in_progress':
      return {
        badgeClass: 'badge--warn',
        badgeLabel: 'Đang tạo',
        entryVariantClass: 'job-entry job-entry--warn',
      };
    case 'queued':
      return {
        badgeClass: 'badge--muted',
        badgeLabel: 'Đang chờ',
        entryVariantClass: 'job-entry job-entry--warn',
      };
    case 'cancelled':
      return {
        badgeClass: 'badge--muted',
        badgeLabel: 'Đã hủy',
        entryVariantClass: 'job-entry job-entry--error',
      };
  }
}
