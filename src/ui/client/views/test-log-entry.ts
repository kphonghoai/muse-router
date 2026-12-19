import type { TestLogItem } from '../api-client.ts';
import {
  type TestLogDisplayContext,
  classifyTestLogEntry,
  escapeSafeTestLogText,
  formatTestLogAccount,
  formatTestLogRoute,
  formatTestLogTimestamp,
  formatTestTypeLabel,
} from '../formatters/test-log-format.ts';

function renderGuidanceBlockHtml(
  guidanceText: string | null,
  showQuickLinks: boolean,
  autoDisabled: boolean,
): string {
  if (guidanceText === null && !showQuickLinks) {
    return '';
  }

  const guidanceBoxClass = autoDisabled
    ? 'test-log-guidance test-log-guidance--warn'
    : 'test-log-guidance';
  const textHtml =
    guidanceText !== null
      ? `<p class="test-log-guidance-text">${escapeSafeTestLogText(guidanceText)}</p>`
      : '';
  const linksHtml = showQuickLinks
    ? '<div class="test-log-quick-links">' +
      '<a class="btn btn--sm" href="#/proxies" data-quick-link="proxies">Quản lý Proxy (#/proxies)</a>' +
      '<a class="btn btn--sm" href="#/accounts" data-quick-link="accounts">Account Pool (#/accounts)</a>' +
      '</div>'
    : '';

  return `<div class="${guidanceBoxClass}" data-section="test-log-guidance">${textHtml}${linksHtml}</div>`;
}

/**
 * Renders a single classified diagnostic test-log entry card with semantic status badges,
 * tabular elapsed duration, route context, cookie-alive/auto-disabled indicators,
 * actionable Vietnamese guidance, quick-navigation links, and strict XSS/secret hygiene.
 */
export function renderTestLogEntryHtml(
  entry: TestLogItem,
  context: TestLogDisplayContext = {},
): string {
  const classified = classifyTestLogEntry(entry);
  const safeId = escapeSafeTestLogText(entry.id);
  const safeTimestamp = escapeSafeTestLogText(formatTestLogTimestamp(entry.at));
  const safeTypeLabel = escapeSafeTestLogText(formatTestTypeLabel(entry.testType));
  const safeAccount = escapeSafeTestLogText(formatTestLogAccount(entry, context));
  const safeRoute = escapeSafeTestLogText(formatTestLogRoute(entry, context));
  const safeMessage = escapeSafeTestLogText(entry.message);

  const cookieAliveBadge = classified.cookieAliveWarning
    ? '<span class="badge badge--ok" data-indicator="cookie-alive">Cookie còn sống</span>'
    : '';

  const autoDisabledBadge = classified.autoDisabled
    ? '<span class="badge badge--error" data-indicator="auto-disabled">Tài khoản đã tự động tắt</span>'
    : '';

  const routeBadgeClass = entry.route === 'direct' ? 'badge--muted' : 'badge--ok';
  const entryVariantClass =
    entry.classification === 'region_blocked'
      ? 'test-log-entry test-log-entry--warn'
      : entry.classification === 'ok'
        ? 'test-log-entry test-log-entry--ok'
        : 'test-log-entry test-log-entry--error';

  const guidanceHtml = renderGuidanceBlockHtml(
    classified.guidanceText,
    classified.showProxyAccountQuickLinks,
    classified.autoDisabled,
  );

  return (
    `<article class="${entryVariantClass}" data-test-log-id="${safeId}" data-test-type="${escapeSafeTestLogText(entry.testType)}" data-classification="${escapeSafeTestLogText(entry.classification)}">` +
    '<header class="test-log-entry-header">' +
    '<div class="test-log-entry-badges">' +
    `<span class="badge ${classified.badgeClass}" data-badge="classification">${escapeSafeTestLogText(classified.badgeLabel)}</span>` +
    `<span class="badge badge--muted" data-badge="test-type">${safeTypeLabel}</span>` +
    cookieAliveBadge +
    autoDisabledBadge +
    '</div>' +
    '<div class="test-log-entry-timing">' +
    `<span class="test-log-duration mono tabular-nums" data-field="duration">${escapeSafeTestLogText(classified.durationText)}</span>` +
    `<time class="test-log-time mono tabular-nums" data-field="timestamp">${safeTimestamp}</time>` +
    '</div>' +
    '</header>' +
    '<div class="test-log-entry-meta">' +
    `<span class="test-log-meta-item"><span class="test-log-meta-label">Tài khoản:</span> <strong class="mono">${safeAccount}</strong></span>` +
    `<span class="test-log-meta-item"><span class="test-log-meta-label">Tuyến kết nối:</span> <span class="badge ${routeBadgeClass}" data-field="route">${safeRoute}</span></span>` +
    '</div>' +
    `<p class="test-log-message" data-field="message">${safeMessage}</p>` +
    guidanceHtml +
    '</article>'
  );
}

/**
 * Renders a list of classified diagnostic test-log entries in display order.
 */
export function renderTestLogEntriesHtml(
  entries: readonly TestLogItem[],
  context: TestLogDisplayContext = {},
): string {
  const itemsHtml = entries.map((entry) => renderTestLogEntryHtml(entry, context)).join('');
  return `<div class="test-log-list" data-list="test-log-entries">${itemsHtml}</div>`;
}
