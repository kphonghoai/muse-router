import {
  AdminApiClient,
  AdminApiError,
  type AccountPoolMeta,
  type BulkAccountImportResponse,
  type ListAccountsResponse,
  type MaskedAccountItem,
  type MaskedProxyItem,
  type ReloginJobItem,
} from '../api-client.ts';
import {
  escapeSafeText,
  formatInteger,
  formatPercent,
  sanitizeDisplayText,
} from '../dom-utils.ts';
import { computeAccountLruMap, formatLruTimestamp } from '../formatters/lru-format.ts';

/** Aggregated summary counters displayed above the Account Pool table. */
export interface AccountPoolStatsSummary {
  readonly total: number;
  readonly enabled: number;
  readonly disabled: number;
  readonly healthy: number;
  readonly expired: number;
  readonly totalRequests: number;
  readonly totalSuccesses: number;
  readonly totalFailures: number;
  readonly successRateText: string;
}

/** Active delete-confirmation modal/banner state for an account row. */
export interface DeleteConfirmationState {
  readonly accountId: string;
  readonly label: string;
}

/** State for the admin Pool Export credential-warning dialog and progress feedback. */
export interface ExportWarningState {
  readonly open: boolean;
  readonly exporting: boolean;
  readonly feedback: string | null;
  readonly error: string | null;
}

/** State for the Pool JSON restore import flow. */
export interface PoolJsonImportState {
  readonly importing: boolean;
  readonly summary: BulkAccountImportResponse | null;
  readonly error: string | null;
}

/** Inline per-account proxy assignment save status feedback. */
export interface AccountRowProxyFeedback {
  readonly status: 'saving' | 'saved' | 'error';
  readonly message: string;
}

/** Inline per-account diagnostic cookie/video test status feedback. */
export interface AccountTestRowFeedback {
  readonly status: 'running' | 'done' | 'unavailable' | 'error';
  readonly kind: 'cookie' | 'video';
  readonly message: string;
  readonly classification?: string;
  readonly autoDisabled?: boolean;
}

/** Options accepted by {@link renderAccountPoolTableHtml}. */
export interface AccountPoolTableRenderOptions {
  readonly accounts: readonly MaskedAccountItem[];
  readonly poolMeta: AccountPoolMeta;
  readonly proxies?: readonly MaskedProxyItem[];
  readonly pendingAccountIds?: ReadonlySet<string>;
  readonly proxyFeedbackByAccountId?: Readonly<Record<string, AccountRowProxyFeedback>>;
  readonly testFeedbackByAccountId?: Readonly<Record<string, AccountTestRowFeedback>>;
  readonly reloginJobByAccountId?: Readonly<Record<string, ReloginJobItem>>;
  readonly deleteConfirm?: DeleteConfirmationState | null;
  readonly exportWarning?: ExportWarningState;
  readonly poolJsonImport?: PoolJsonImportState;
  readonly renderProxyCell?: (account: MaskedAccountItem) => string;
}

/** Browser blob download adapter allowing deterministic offline testing of URL revocation. */
export interface DownloadAdapter {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  triggerDownload(url: string, filename: string): void;
}

/** Outcome returned by {@link exportAccountPoolWithDownload}. */
export interface ExportDownloadResult {
  readonly filename: string;
  readonly exportedAt: string;
  readonly revoked: boolean;
}

function createDefaultDownloadAdapter(): DownloadAdapter {
  return {
    createObjectURL: (blob: Blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url: string) => {
      URL.revokeObjectURL(url);
    },
    triggerDownload: (url: string, filename: string) => {
      if (typeof document === 'undefined') {
        return;
      }
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    },
  };
}

/**
 * Computes Account Pool summary metrics from the active account list and cumulative `poolMeta`.
 */
export function computeAccountPoolStats(
  accounts: readonly MaskedAccountItem[],
  poolMeta: AccountPoolMeta,
): AccountPoolStatsSummary {
  let enabled = 0;
  let disabled = 0;
  let healthy = 0;
  let expired = 0;

  for (const account of accounts) {
    if (account.enabled) {
      enabled += 1;
    } else {
      disabled += 1;
    }
    if (account.keepAlive.lastStatus === 'session_expired') {
      expired += 1;
    } else if (account.enabled) {
      healthy += 1;
    }
  }

  return {
    total: accounts.length,
    enabled,
    disabled,
    healthy,
    expired,
    totalRequests: poolMeta.totalRequests,
    totalSuccesses: poolMeta.totalSuccesses,
    totalFailures: poolMeta.totalFailures,
    successRateText: formatPercent(poolMeta.totalSuccesses, poolMeta.totalRequests),
  };
}

/**
 * Formats a non-secret masked cookie summary indicator (never reveals raw cookie strings).
 */
export function formatMaskedCookieIndicator(cookies: MaskedAccountItem['cookies']): string {
  const parts: string[] = [cookies.hasHatchSess ? 'hatch_sess ••••' : 'hatch_sess (thiếu)'];
  const extras: string[] = [];
  if (cookies.hasHatchVml) {
    extras.push('vml');
  }
  if (cookies.hasHatchGw) {
    extras.push('gw');
  }
  if (cookies.hasHatchNativeAuthDevice) {
    extras.push('device');
  }
  if (extras.length > 0) {
    parts.push(`+${extras.join(', ')}`);
  }
  return parts.join(' ');
}

function renderAccountStatusCell(account: MaskedAccountItem): string {
  let statusBadge: string;
  if (account.keepAlive.lastStatus === 'session_expired') {
    statusBadge = '<span class="badge badge--error">Hết phiên</span>';
  } else if (!account.enabled) {
    statusBadge = '<span class="badge badge--muted">Đã tắt</span>';
  } else if (account.keepAlive.lastStatus === 'error') {
    statusBadge = '<span class="badge badge--warn">Cảnh báo ping</span>';
  } else {
    statusBadge = '<span class="badge badge--ok">Khả dụng</span>';
  }

  const lastPingText =
    account.keepAlive.lastPingAt !== null
      ? `Ping: ${formatLruTimestamp(account.keepAlive.lastPingAt)}`
      : 'Ping: chưa kiểm tra';

  const reasonHtml =
    !account.enabled && account.disabledReason !== null && account.disabledReason.trim().length > 0
      ? `<div class="table-subtext">Lý do: ${escapeSafeText(account.disabledReason)}</div>`
      : '';

  return (
    `<div>${statusBadge}</div>` +
    `<div class="table-subtext mono">${escapeSafeText(lastPingText)}</div>` +
    reasonHtml
  );
}

function renderDefaultProxyCell(account: MaskedAccountItem): string {
  const isDirect = account.proxyId.trim().length === 0 || account.proxyId === 'direct';
  return isDirect
    ? '<span class="badge badge--muted">Không dùng (trực tiếp)</span>'
    : `<span class="badge badge--ok mono">${escapeSafeText(account.proxyId)}</span>`;
}

function renderTestFeedbackBadge(feedback: AccountTestRowFeedback | undefined): string {
  if (feedback === undefined) {
    return '';
  }
  let badgeClass = 'badge--muted';
  if (feedback.status === 'done') {
    badgeClass =
      feedback.classification === 'ok'
        ? 'badge--ok'
        : feedback.classification === 'region_blocked'
          ? 'badge--warn'
          : 'badge--error';
  } else if (feedback.status === 'unavailable') {
    badgeClass = 'badge--warn';
  } else if (feedback.status === 'error') {
    badgeClass = 'badge--error';
  }
  const autoDisabledNote = feedback.autoDisabled === true ? ' · Đã tự tắt account' : '';
  return `<div class="table-subtext"><span class="badge ${badgeClass}">${escapeSafeText(feedback.message + autoDisabledNote)}</span></div>`;
}

function renderReloginStatusBadge(job: ReloginJobItem | undefined): string {
  if (job === undefined) {
    return '';
  }
  let badgeClass = 'badge--muted';
  let label = `Relogin: ${job.status}`;
  if (job.status === 'done') {
    badgeClass = 'badge--ok';
    label = 'Relogin: xong';
  } else if (job.status === 'running') {
    badgeClass = 'badge--warn';
    label = `Relogin: đang chạy (${job.phase})`;
  } else if (job.status === 'queued') {
    badgeClass = 'badge--muted';
    label = 'Relogin: đang chờ hàng đợi';
  } else if (job.status === 'waiting_code') {
    badgeClass = 'badge--warn';
    label = 'Relogin: chờ mã email';
  } else if (job.status === 'manual') {
    badgeClass = 'badge--warn';
    label = 'Relogin: thủ công';
  } else if (job.status === 'failed') {
    badgeClass = 'badge--error';
    label = 'Relogin: lỗi';
  }
  const reasonNote =
    job.reason !== null && job.reason.trim().length > 0
      ? ` — ${escapeSafeText(job.reason)}`
      : '';
  return `<div class="table-subtext"><span class="badge ${badgeClass}" data-relogin-status="${escapeSafeText(job.status)}">${escapeSafeText(label)}</span>${reasonNote}</div>`;
}

/**
 * Renders the Account Pool summary KPI strip above the accounts table.
 */
export function renderAccountPoolStatsBarHtml(stats: AccountPoolStatsSummary): string {
  return (
    '<section class="kpi-grid" aria-label="Thống kê Account Pool">' +
    '<article class="kpi-card">' +
    '<span class="kpi-label">Tổng account</span>' +
    `<strong class="kpi-value tabular-nums">${formatInteger(stats.total)}</strong>` +
    `<span class="kpi-sub tabular-nums">Khỏe mạnh ${formatInteger(stats.healthy)} · Hết phiên ${formatInteger(stats.expired)}</span>` +
    '</article>' +
    '<article class="kpi-card">' +
    '<span class="kpi-label">Khả dụng</span>' +
    `<strong class="kpi-value kpi-value--ok tabular-nums">${formatInteger(stats.enabled)}</strong>` +
    '<span class="kpi-sub">Đang hoạt động trong vòng quay LRU</span>' +
    '</article>' +
    '<article class="kpi-card">' +
    '<span class="kpi-label">Đã tắt</span>' +
    `<strong class="kpi-value kpi-value--muted tabular-nums">${formatInteger(stats.disabled)}</strong>` +
    '<span class="kpi-sub">Loại trừ khỏi vòng quay LRU</span>' +
    '</article>' +
    '<article class="kpi-card">' +
    '<span class="kpi-label">Tổng request</span>' +
    `<strong class="kpi-value tabular-nums">${formatInteger(stats.totalRequests)}</strong>` +
    `<span class="kpi-sub tabular-nums">OK ${formatInteger(stats.totalSuccesses)} / Lỗi ${formatInteger(stats.totalFailures)} (${escapeSafeText(stats.successRateText)})</span>` +
    '</article>' +
    '</section>'
  );
}

/**
 * Renders the permanent-deletion confirmation box clearly contrasting reversible
 * disable against irreversible permanent deletion.
 */
export function renderDeleteConfirmDialogHtml(confirm: DeleteConfirmationState | null): string {
  if (confirm === null) {
    return '';
  }
  const safeLabel = escapeSafeText(confirm.label.trim().length > 0 ? confirm.label : confirm.accountId);
  const safeId = escapeSafeText(confirm.accountId);
  return (
    '<div class="confirm-box banner--error" role="alertdialog" aria-label="Xác nhận xóa vĩnh viễn tài khoản" data-dialog="delete-account">' +
    '<div class="confirm-box-body">' +
    `<strong>Xóa vĩnh viễn tài khoản "${safeLabel}" (<code class="mono">${safeId}</code>)?</strong>` +
    '<p class="muted-text">Lưu ý: <strong>Tạm tắt</strong> chỉ loại khỏi vòng quay LRU và có thể bật lại bất cứ lúc nào. ' +
    '<strong>Xóa vĩnh viễn</strong> sẽ gỡ bỏ hoàn toàn tài khoản và cookie đã lưu, không thể hoàn tác.</p>' +
    '</div>' +
    '<div class="action-group">' +
    `<button type="button" class="btn btn--danger btn--sm" data-action="confirm-delete-account" data-account-id="${safeId}">Xóa vĩnh viễn</button>` +
    '<button type="button" class="btn btn--sm" data-action="cancel-delete-account">Hủy</button>' +
    '</div>' +
    '</div>'
  );
}

/**
 * Renders the sensitive-credential warning dialog shown prior to invoking admin pool export.
 */
export function renderExportWarningDialogHtml(exportWarning: ExportWarningState): string {
  if (!exportWarning.open) {
    return '';
  }
  const disabledAttr = exportWarning.exporting ? ' disabled' : '';
  const confirmLabel = exportWarning.exporting ? 'Đang xuất...' : 'Tôi hiểu, tải file JSON';
  return (
    '<div class="confirm-box banner--warn" role="alertdialog" aria-label="Cảnh báo bảo mật khi xuất Pool" data-dialog="export-pool-warning">' +
    '<div class="confirm-box-body">' +
    '<strong>Cảnh báo bảo mật: File xuất chứa thông tin đăng nhập nhạy cảm</strong>' +
    '<p class="muted-text">Tệp JSON xuất từ quản trị chứa đầy đủ cookie phiên đăng nhập (bao gồm <code>hatch_sess</code>). ' +
    'Chỉ lưu trữ cục bộ an toàn và tuyệt đối không chia sẻ công khai.</p>' +
    '</div>' +
    '<div class="action-group">' +
    `<button type="button" class="btn btn--primary btn--sm" data-action="confirm-export-pool"${disabledAttr}>${confirmLabel}</button>` +
    `<button type="button" class="btn btn--sm" data-action="cancel-export-pool"${disabledAttr}>Hủy</button>` +
    '</div>' +
    '</div>'
  );
}

/**
 * Renders the Pool Import JSON & Export backup toolbar plus any inline status banners.
 */
export function renderPoolImportExportToolbarHtml(
  exportWarning?: ExportWarningState,
  poolJsonImport?: PoolJsonImportState,
): string {
  const exportBanner =
    exportWarning?.feedback !== null && exportWarning?.feedback !== undefined
      ? `<div class="banner banner--ok" data-banner="export-feedback">${escapeSafeText(exportWarning.feedback)}</div>`
      : exportWarning?.error !== null && exportWarning?.error !== undefined
        ? `<div class="banner banner--error" data-banner="export-error">${escapeSafeText(exportWarning.error)}</div>`
        : '';

  let importSummaryBanner = '';
  if (poolJsonImport?.error !== null && poolJsonImport?.error !== undefined) {
    importSummaryBanner = `<div class="banner banner--error" data-banner="pool-import-error">${escapeSafeText(poolJsonImport.error)}</div>`;
  } else if (poolJsonImport?.summary !== null && poolJsonImport?.summary !== undefined) {
    const s = poolJsonImport.summary;
    const errorItems =
      s.errors.length > 0
        ? '<ul class="import-error-list">' +
          s.errors
            .slice(0, 10)
            .map((err) => `<li>Dòng ${formatInteger(err.line)}: ${escapeSafeText(err.reason)}</li>`)
            .join('') +
          '</ul>'
        : '';
    importSummaryBanner =
      `<div class="banner ${s.failedCount > 0 ? 'banner--warn' : 'banner--ok'}" data-banner="pool-import-summary">` +
      '<div>' +
      `<strong class="tabular-nums">Nhập Pool JSON hoàn tất: ${formatInteger(s.importedCount)} thành công · ${formatInteger(s.failedCount)} lỗi</strong>` +
      errorItems +
      '</div>' +
      '</div>';
  }

  const importDisabledAttr = poolJsonImport?.importing === true ? ' disabled' : '';

  return (
    '<div class="pool-toolbar">' +
    '<div class="action-group">' +
    '<button type="button" class="btn btn--sm" data-action="open-export-warning">Export Pool JSON</button>' +
    `<label class="btn btn--sm file-upload-btn" data-action="import-pool-json-label">` +
    `${poolJsonImport?.importing === true ? 'Đang nhập...' : 'Import Pool JSON'}` +
    `<input type="file" accept="application/json,.json" data-input="import-pool-json" class="sr-only-input"${importDisabledAttr} />` +
    '</label>' +
    '</div>' +
    '</div>' +
    (exportWarning !== undefined ? renderExportWarningDialogHtml(exportWarning) : '') +
    exportBanner +
    importSummaryBanner
  );
}

/**
 * Renders the complete Account Pool table panel including LRU indicators, masked cookies,
 * per-account request/success/failure counts, diagnostic test triggers, enable/disable toggles,
 * delete confirmation, and Pool Import/Export controls.
 */
export function renderAccountPoolTableHtml(options: AccountPoolTableRenderOptions): string {
  const stats = computeAccountPoolStats(options.accounts, options.poolMeta);
  const lruMap = computeAccountLruMap(options.accounts);
  const pendingIds = options.pendingAccountIds ?? new Set<string>();
  const proxyFeedbackMap = options.proxyFeedbackByAccountId ?? {};
  const testFeedbackMap = options.testFeedbackByAccountId ?? {};
  const reloginJobMap = options.reloginJobByAccountId ?? {};

  const toolbarHtml = renderPoolImportExportToolbarHtml(
    options.exportWarning,
    options.poolJsonImport,
  );
  const deleteDialogHtml = renderDeleteConfirmDialogHtml(options.deleteConfirm ?? null);

  const tableBodyHtml =
    options.accounts.length === 0
      ? '<p class="muted-text">Chưa có tài khoản nào trong pool. Sử dụng biểu mẫu nhập cookie bên trên để thêm tài khoản.</p>'
      : '<div class="table-wrap">' +
        '<table class="data-table" aria-label="Danh sách tài khoản trong Account Pool">' +
        '<thead><tr>' +
        '<th>Tài khoản &amp; Cookie</th>' +
        '<th>Trạng thái / Keep-alive</th>' +
        '<th>Vòng quay LRU / Quota</th>' +
        '<th class="numeric-col">Request / OK / Lỗi</th>' +
        '<th>Proxy</th>' +
        '<th class="numeric-col">Kiểm tra &amp; Thao tác</th>' +
        '</tr></thead>' +
        '<tbody>' +
        options.accounts
          .map((account) => {
            const safeId = escapeSafeText(account.id);
            const displayLabel = escapeSafeText(
              account.label.trim().length > 0 ? account.label : account.id,
            );
            const maskedCookies = escapeSafeText(formatMaskedCookieIndicator(account.cookies));
            const lru = lruMap.get(account.id);
            const lruBadgeClass = lru?.badgeClass ?? 'badge--muted';
            const lruBadgeText = escapeSafeText(lru?.badgeText ?? 'Ngoài LRU');
            const lruLastUsed = escapeSafeText(lru?.lastUsedText ?? 'Chưa dùng');
            const lruReasonHtml =
              lru?.reasonText !== null && lru?.reasonText !== undefined
                ? `<div class="table-subtext">${escapeSafeText(lru.reasonText)}</div>`
                : '';

            const successRate = formatPercent(account.stats.successCount, account.stats.requestCount);
            const isPending = pendingIds.has(account.id);
            const disabledAttr = isPending ? ' disabled' : '';

            const proxyCellHtml =
              options.renderProxyCell !== undefined
                ? options.renderProxyCell(account)
                : renderDefaultProxyCell(account);

            const proxyFeedback = proxyFeedbackMap[account.id];
            const proxyFeedbackHtml =
              proxyFeedback !== undefined
                ? `<div class="table-subtext"><span class="badge ${
                    proxyFeedback.status === 'saved'
                      ? 'badge--ok'
                      : proxyFeedback.status === 'error'
                        ? 'badge--error'
                        : 'badge--muted'
                  }">${escapeSafeText(proxyFeedback.message)}</span></div>`
                : '';

            const testFeedback = testFeedbackMap[account.id];
            const isTesting = testFeedback?.status === 'running';
            const reloginJob = reloginJobMap[account.id];
            const isReloginActive =
              reloginJob?.status === 'queued' || reloginJob?.status === 'running';
            const testDisabledAttr = isPending || isTesting ? ' disabled' : '';
            const reloginDisabledAttr = isPending || isReloginActive ? ' disabled' : '';

            const toggleLabel = account.enabled ? 'Tắt' : 'Bật';
            const toggleClass = account.enabled ? 'btn btn--sm' : 'btn btn--primary btn--sm';

            return (
              `<tr data-account-row="${safeId}">` +
              '<td>' +
              `<div><strong>${displayLabel}</strong></div>` +
              `<div class="table-subtext mono">${safeId}</div>` +
              `<div class="table-subtext mono">${maskedCookies}</div>` +
              '</td>' +
              `<td>${renderAccountStatusCell(account)}</td>` +
              '<td>' +
              `<div><span class="badge ${lruBadgeClass}" data-lru-badge="${safeId}">${lruBadgeText}</span></div>` +
              `<div class="table-subtext mono">Dùng cuối: ${lruLastUsed}</div>` +
              `<div class="table-subtext">Quota: ${account.quota?.weeklyUsedPercent !== null && account.quota?.weeklyUsedPercent !== undefined ? `${account.quota.weeklyUsedPercent}% đã dùng${account.quota.plan ? ` · ${escapeSafeText(account.quota.plan)}` : ''}` : 'chưa đọc được'}</div>` +
              (account.vmCooldownUntil ? `<div class="table-subtext">VM nghỉ tới ${escapeSafeText(account.vmCooldownUntil)}</div>` : '') +
              lruReasonHtml +
              '</td>' +
              '<td class="numeric-col tabular-nums">' +
              `<div><strong>${formatInteger(account.stats.requestCount)}</strong> req</div>` +
              '<div class="table-subtext">' +
              `<span class="status-text-ok">${formatInteger(account.stats.successCount)}</span> / ` +
              `<span class="status-text-error">${formatInteger(account.stats.failureCount)}</span> ` +
              `(${escapeSafeText(successRate)})` +
              '</div>' +
              '</td>' +
              `<td>${proxyCellHtml}${proxyFeedbackHtml}</td>` +
              '<td class="numeric-col">' +
              '<div class="action-group action-group--end">' +
              `<button type="button" class="btn btn--sm" data-action="test-cookie" data-account-id="${safeId}"${testDisabledAttr}>Test cookie</button>` +
              `<button type="button" class="btn btn--sm" data-action="test-video" data-account-id="${safeId}"${testDisabledAttr}>Test video</button>` +
              `<button type="button" class="btn btn--sm" data-action="relogin-account" data-account-id="${safeId}"${reloginDisabledAttr}>Đăng nhập lại</button>` +
              `<button type="button" class="${toggleClass}" data-action="toggle-account" data-account-id="${safeId}" data-next-enabled="${account.enabled ? 'false' : 'true'}"${disabledAttr}>${toggleLabel}</button>` +
              `<button type="button" class="btn btn--danger btn--sm" data-action="request-delete-account" data-account-id="${safeId}" data-account-label="${displayLabel}"${disabledAttr}>Xóa</button>` +
              '</div>' +
              renderTestFeedbackBadge(testFeedback) +
              renderReloginStatusBadge(reloginJob) +
              '</td>' +
              '</tr>'
            );
          })
          .join('') +
        '</tbody></table></div>';

  return (
    renderAccountPoolStatsBarHtml(stats) +
    '<section class="panel" id="account-pool-table-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Danh sách tài khoản (Account Pool)</h2>' +
    '<p class="panel-subtitle">Xoay vòng LRU trên các tài khoản khả dụng; tài khoản đã tắt hoặc hết phiên tự động loại khỏi vòng quay.</p>' +
    '</div>' +
    `<span class="badge badge--muted tabular-nums">${formatInteger(stats.total)} tài khoản</span>` +
    '</div>' +
    toolbarHtml +
    deleteDialogHtml +
    tableBodyHtml +
    '</section>'
  );
}

/**
 * Toggles an account's enabled state via `POST /admin/api/accounts/:id/enable` or `/disable`
 * and reloads the fresh account pool list and cumulative counters.
 */
export async function toggleAccountEnabled(
  apiClient: AdminApiClient,
  account: MaskedAccountItem,
): Promise<ListAccountsResponse> {
  if (account.enabled) {
    await apiClient.disableAccount(account.id);
  } else {
    await apiClient.enableAccount(account.id);
  }
  return apiClient.listAccounts();
}

/**
 * Permanently deletes an account via `DELETE /admin/api/accounts/:id`
 * and reloads the fresh account pool list.
 */
export async function deleteAccountAndRefresh(
  apiClient: AdminApiClient,
  accountId: string,
): Promise<ListAccountsResponse> {
  await apiClient.deleteAccount(accountId);
  return apiClient.listAccounts();
}

/**
 * Invokes `POST /admin/api/accounts/export`, serializes the exported pool JSON into a Blob
 * download, and guarantees immediate revocation of the created object URL.
 */
export async function exportAccountPoolWithDownload(
  apiClient: AdminApiClient,
  adapter: DownloadAdapter = createDefaultDownloadAdapter(),
): Promise<ExportDownloadResult> {
  const payload = await apiClient.exportAccountPool();
  const exportedAt = new Date().toISOString();
  const safeStamp = exportedAt.replace(/[:.]/g, '-');
  const filename = `muse-station-pool-export-${safeStamp}.json`;
  const serialized = JSON.stringify(payload, null, 2);
  const blob = new Blob([serialized], { type: 'application/json;charset=utf-8' });

  const objectUrl = adapter.createObjectURL(blob);
  let revoked = false;
  try {
    adapter.triggerDownload(objectUrl, filename);
  } finally {
    adapter.revokeObjectURL(objectUrl);
    revoked = true;
  }

  return {
    filename,
    exportedAt,
    revoked,
  };
}

/**
 * Parses an uploaded Pool JSON text safely (never echoing raw cookie values on syntax error)
 * and restores accounts via `POST /admin/api/accounts/import/pool`.
 */
export async function importAccountPoolJsonText(
  apiClient: AdminApiClient,
  rawJsonText: string,
): Promise<BulkAccountImportResponse> {
  const trimmed = rawJsonText.trim();
  if (trimmed.length === 0) {
    throw new Error('File Pool JSON trống. Vui lòng chọn tệp JSON hợp lệ.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('File Pool JSON không đúng cú pháp JSON. Vui lòng kiểm tra lại tệp.');
  }

  return apiClient.importAccountPool(parsed);
}

/**
 * Runs a per-account diagnostic test (`cookie` or `video`) via `POST /admin/api/accounts/:id/test`.
 * Returns a clean `'unavailable'` state if the endpoint returns `404` or `501`.
 */
export async function triggerAccountDiagnosticTest(
  apiClient: AdminApiClient,
  accountId: string,
  kind: 'cookie' | 'video',
): Promise<AccountTestRowFeedback> {
  try {
    const outcome = await apiClient.runAccountTest(accountId, { kind });
    const seconds = (outcome.testLog.durationMs / 1000).toFixed(1);
    const kindLabel = kind === 'cookie' ? 'Test cookie' : 'Test video';
    return {
      status: 'done',
      kind,
      classification: outcome.testLog.classification,
      autoDisabled: outcome.autoDisabled,
      message: `${kindLabel}: ${outcome.testLog.classification} (~${seconds}s)`,
    };
  } catch (error: unknown) {
    if (error instanceof AdminApiError && (error.statusCode === 404 || error.statusCode === 501)) {
      return {
        status: 'unavailable',
        kind,
        message: 'Tính năng kiểm tra chưa sẵn sàng trên server',
      };
    }
    const reason = error instanceof Error ? error.message : 'Kiểm tra thất bại';
    return {
      status: 'error',
      kind,
      message: sanitizeDisplayText(reason),
    };
  }
}
