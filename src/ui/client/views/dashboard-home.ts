import type {
  AdminApiClient,
  ApiKeyItem,
  DashboardCdpStatusValue,
  DashboardNanoBananaStatus,
  DashboardPoolSummary,
  DashboardResponse,
  EgressRouteItem,
  MaskedAccountItem,
  StationRestartResponse,
  TelemetrySnapshotItem,
  TelemetryTimeRangeKey,
} from '../api-client.ts';
import {
  escapeHtml,
  escapeSafeText,
  formatInteger,
  formatPercent,
  sanitizeDisplayText,
} from '../dom-utils.ts';
import { renderTelemetryHudSectionHtml } from './telemetry-section.ts';

const DEFAULT_STATION_ORIGIN = 'http://127.0.0.1:18610';

/** Minimal clipboard adapter accepted by {@link copyTextToClipboard}. */
export interface ClipboardLike {
  writeText(text: string): Promise<void>;
}

/** Visual presentation descriptor for the Chrome CDP status badge. */
export interface CdpIndicatorViewModel {
  readonly status: DashboardCdpStatusValue;
  readonly label: string;
  readonly badgeClass: 'badge--ok' | 'badge--warn' | 'badge--error';
  readonly dotClass: 'status-dot--ok' | 'status-dot--warn' | 'status-dot--error';
  readonly description: string;
}

/** Formatted Pool Overview summary view model. */
export interface PoolOverviewViewModel {
  readonly summaryLine: string;
  readonly successRateText: string;
  readonly progressPercent: number;
}

/** Single stage descriptor inside the "Luồng kết nối" diagram. */
export interface ConnectionFlowStage {
  readonly step: string;
  readonly title: string;
  readonly detail: string;
  readonly badgeText: string;
  readonly badgeClass: 'badge--ok' | 'badge--warn' | 'badge--error' | 'badge--muted';
}

/** Complete render state for the Dashboard Home (`#/`) view. */
export interface DashboardHomeViewState {
  readonly baseUrl: string;
  readonly dashboard: DashboardResponse;
  readonly accounts: readonly MaskedAccountItem[];
  readonly apiKeys: readonly ApiKeyItem[];
  readonly copyFeedback: string | null;
  readonly newlyCreatedKey: string | null;
  readonly errorMessage: string | null;
  readonly keyErrorMessage: string | null;
  readonly telemetry?: TelemetrySnapshotItem | null;
  readonly egressRoutes?: readonly EgressRouteItem[];
  readonly activeRange?: TelemetryTimeRangeKey;
  readonly liveEnabled?: boolean;
  readonly syncing?: boolean;
  readonly syncFeedback?: string | null;
  readonly restartConfirmOpen?: boolean;
  readonly restarting?: boolean;
  readonly draining?: boolean;
  readonly drainJobsRemaining?: number;
  readonly drainCancelling?: boolean;
  readonly restartFeedback?: string | null;
  readonly restartError?: string | null;
}

/** Data bundle fetched by {@link loadDashboardHomeData}. */
export interface LoadedDashboardHomeData {
  readonly dashboard: DashboardResponse;
  readonly accounts: readonly MaskedAccountItem[];
  readonly apiKeys: readonly ApiKeyItem[];
  readonly telemetry: TelemetrySnapshotItem | null;
  readonly egressRoutes: readonly EgressRouteItem[];
  readonly restartStatus?: StationRestartResponse | null;
  readonly errorMessage: string | null;
}

/** Interactive action callbacks accepted by {@link bindDashboardHomeEvents}. */
export interface DashboardHomeActionHandlers {
  readonly onCopyBaseUrl: () => Promise<void> | void;
  readonly onCopyNewApiKey: () => Promise<void> | void;
  readonly onCreateApiKey: (label: string) => Promise<void> | void;
  readonly onRevokeApiKey: (keyId: string) => Promise<void> | void;
  readonly onSelectTelemetryRange?: (range: TelemetryTimeRangeKey) => Promise<void> | void;
  readonly onToggleLiveTelemetry?: () => void;
  readonly onSyncStation?: () => Promise<void> | void;
  readonly onRequestRestartStation?: () => void;
  readonly onConfirmRestartStation?: () => Promise<void> | void;
  readonly onCancelRestartStation?: () => void;
  readonly onCancelDrainStation?: () => Promise<void> | void;
}

/**
 * Derives the local OpenAI-compatible BASE URL (`${origin}/v1`) from the serving origin.
 * Falls back to `http://127.0.0.1:18610/v1` when origin is empty.
 */
export function computeBaseUrl(origin: string): string {
  const trimmed = origin.trim().replace(/\/+$/, '');
  if (trimmed.length === 0 || trimmed === 'null') {
    return `${DEFAULT_STATION_ORIGIN}/v1`;
  }
  return `${trimmed}/v1`;
}

/**
 * Maps Chrome CDP status (`running` / `stopped` / `unavailable`) to its exact Vietnamese
 * indicator label and semantic badge styling.
 */
export function formatCdpIndicator(status: DashboardCdpStatusValue): CdpIndicatorViewModel {
  if (status === 'running') {
    return {
      status,
      label: 'Chrome CDP Đang chạy',
      badgeClass: 'badge--ok',
      dotClass: 'status-dot--ok',
      description: 'Cầu nối Chrome CDP sẵn sàng cho tác vụ trình duyệt.',
    };
  }
  if (status === 'stopped') {
    return {
      status,
      label: 'Chrome CDP Đã dừng',
      badgeClass: 'badge--error',
      dotClass: 'status-dot--error',
      description: 'Không kết nối được tới cổng Chrome CDP đã cấu hình (đang chạy dự phòng).',
    };
  }
  return {
    status,
    label: 'Chrome CDP Chưa cấu hình',
    badgeClass: 'badge--warn',
    dotClass: 'status-dot--warn',
    description: 'Trạm đang chạy ở chế độ cục bộ không dùng Chrome CDP.',
  };
}

/**
 * Builds the Vietnamese Pool Overview line and aggregate success-rate metrics from pool counts.
 */
export function formatPoolOverview(pool: DashboardPoolSummary): PoolOverviewViewModel {
  const successRateText = formatPercent(pool.totalSuccesses, pool.totalRequests);
  const rawPercent =
    pool.totalRequests > 0
      ? Math.max(0, Math.min(100, (pool.totalSuccesses / pool.totalRequests) * 100))
      : 0;
  const progressPercent = Math.round(rawPercent * 10) / 10;

  const summaryLine =
    `${formatInteger(pool.total)} tài khoản · ` +
    `${formatInteger(pool.enabled)} khả dụng / ${formatInteger(pool.disabled)} đã tắt · ` +
    `${formatInteger(pool.totalRequests)} request · ` +
    `Tỷ lệ thành công ${successRateText}`;

  return {
    summaryLine,
    successRateText,
    progressPercent,
  };
}

/**
 * Builds the 4 pipeline stages rendered inside the **"Luồng kết nối"** section.
 */
export function buildConnectionFlowStages(
  dashboard: DashboardResponse,
  accounts: readonly MaskedAccountItem[],
): readonly ConnectionFlowStage[] {
  const proxiedCount = accounts.filter(
    (account) => account.proxyId.trim().length > 0 && account.proxyId !== 'direct',
  ).length;
  const directCount = Math.max(0, accounts.length - proxiedCount);
  const cdp = formatCdpIndicator(dashboard.cdp.status);

  return [
    {
      step: 'Bước 1',
      title: 'Client /v1',
      detail: 'Ứng dụng gọi OpenAI API /v1 kèm Bearer m2a_...',
      badgeText: 'OpenAI /v1',
      badgeClass: 'badge--ok',
    },
    {
      step: 'Bước 2',
      title: 'Muse Station Router & LRU Pool',
      detail: `Xoay vòng LRU trên ${formatInteger(dashboard.pool.enabled)}/${formatInteger(dashboard.pool.total)} account khả dụng`,
      badgeText: `${formatInteger(dashboard.pool.enabled)} khả dụng`,
      badgeClass: dashboard.pool.enabled > 0 ? 'badge--ok' : 'badge--warn',
    },
    {
      step: 'Bước 3',
      title: 'Direct / HTTP Proxy',
      detail: `${formatInteger(proxiedCount)} proxy · ${formatInteger(directCount)} trực tiếp`,
      badgeText: proxiedCount > 0 ? 'Proxy + Direct' : 'Direct',
      badgeClass: proxiedCount > 0 ? 'badge--ok' : 'badge--muted',
    },
    {
      step: 'Bước 4',
      title: 'Muse Upstream / Chrome CDP',
      detail: cdp.description,
      badgeText: cdp.label,
      badgeClass: cdp.badgeClass,
    },
  ];
}

/**
 * Copies text to the clipboard using either an injected adapter or `navigator.clipboard`.
 */
export async function copyTextToClipboard(
  text: string,
  clipboard?: ClipboardLike,
): Promise<boolean> {
  const target: ClipboardLike | undefined =
    clipboard ??
    (typeof navigator !== 'undefined' && navigator.clipboard !== undefined
      ? navigator.clipboard
      : undefined);

  if (target === undefined) {
    return false;
  }

  try {
    await target.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function aggregatePoolFromAccounts(
  accounts: readonly MaskedAccountItem[],
  poolMeta: {
    readonly totalRequests: number;
    readonly totalSuccesses: number;
    readonly totalFailures: number;
  },
): DashboardPoolSummary {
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
  };
}

/**
 * Fetches dashboard summary, account list (for plan/token-credit & flow counts), and API key
 * metadata in parallel. Falls back cleanly to aggregated `/admin/api/accounts` stats if
 * `/admin/api/dashboard` is temporarily unavailable.
 */
export async function loadDashboardHomeData(
  apiClient: AdminApiClient,
  options: { readonly range?: TelemetryTimeRangeKey; readonly probeRoutes?: boolean } = {},
): Promise<LoadedDashboardHomeData> {
  const tzOffsetMinutes = new Date().getTimezoneOffset();
  const [dashboardRes, accountsRes, keysRes, telemetryRes, wireproxyRes, restartRes] =
    await Promise.allSettled([
      apiClient.getDashboard(),
      apiClient.listAccounts(),
      apiClient.listApiKeys(),
      apiClient.getTelemetry({ range: options.range ?? '24h', tzOffsetMinutes }),
      apiClient.getWireproxyStatus({ probe: options.probeRoutes === true }),
      apiClient.getRestartStatus(),
    ]);

  const accounts = accountsRes.status === 'fulfilled' ? accountsRes.value.accounts : [];
  const poolMeta =
    accountsRes.status === 'fulfilled'
      ? accountsRes.value.poolMeta
      : { totalRequests: 0, totalSuccesses: 0, totalFailures: 0 };
  const apiKeys = keysRes.status === 'fulfilled' ? keysRes.value.keys : [];
  const telemetry =
    telemetryRes.status === 'fulfilled' &&
    typeof telemetryRes.value === 'object' &&
    telemetryRes.value !== null &&
    'summary' in telemetryRes.value
      ? telemetryRes.value
      : null;
  const egressRoutes =
    wireproxyRes.status === 'fulfilled' && Array.isArray(wireproxyRes.value.routes)
      ? wireproxyRes.value.routes
      : [];
  const restartStatus =
    restartRes.status === 'fulfilled' &&
    typeof restartRes.value === 'object' &&
    restartRes.value !== null &&
    typeof restartRes.value.status === 'string'
      ? restartRes.value
      : null;

  let dashboard: DashboardResponse;
  let errorMessage: string | null = null;

  if (dashboardRes.status === 'fulfilled') {
    dashboard = dashboardRes.value;
  } else {
    dashboard = {
      pool: aggregatePoolFromAccounts(accounts, poolMeta),
      cdp: { status: 'unavailable' },
    };
    if (accountsRes.status === 'rejected') {
      const reason =
        dashboardRes.reason instanceof Error
          ? dashboardRes.reason.message
          : 'Không thể tải dữ liệu Dashboard';
      errorMessage = sanitizeDisplayText(reason);
    }
  }

  return {
    dashboard,
    accounts,
    apiKeys,
    telemetry,
    egressRoutes,
    restartStatus,
    errorMessage,
  };
}

function renderAccountStatusBadge(account: MaskedAccountItem): string {
  if (account.keepAlive.lastStatus === 'session_expired') {
    return '<span class="badge badge--error">Hết phiên</span>';
  }
  if (!account.enabled) {
    return '<span class="badge badge--muted">Đã tắt</span>';
  }
  return '<span class="badge badge--ok">Khả dụng</span>';
}

function renderAccountsPlanTable(accounts: readonly MaskedAccountItem[]): string {
  if (accounts.length === 0) {
    return (
      '<p class="muted-text">Chưa có tài khoản nào trong pool. ' +
      'Vào <a href="#/accounts">Account Pool</a> để nhập cookie.</p>'
    );
  }

  const rows = accounts
    .map((account) => {
      const displayLabel = escapeSafeText(account.label.trim().length > 0 ? account.label : account.id);
      const safeId = escapeSafeText(account.id);
      const planText =
        account.plan !== null && account.plan.trim().length > 0
          ? escapeSafeText(account.plan)
          : '—';
      const creditText =
        account.tokenCredit !== null && Number.isFinite(account.tokenCredit)
          ? formatInteger(account.tokenCredit)
          : '—';
      const routeText =
        account.proxyId === 'direct' || account.proxyId.trim().length === 0
          ? 'Trực tiếp'
          : escapeSafeText(account.proxyId);

      return (
        '<tr>' +
        `<td><strong>${displayLabel}</strong><div class="muted-text mono">${safeId}</div></td>` +
        `<td>${renderAccountStatusBadge(account)}</td>` +
        `<td><span class="badge badge--muted">${planText}</span></td>` +
        `<td class="numeric-col tabular-nums">${creditText}</td>` +
        `<td class="mono">${routeText}</td>` +
        `<td class="numeric-col tabular-nums">${formatInteger(account.stats.requestCount)}</td>` +
        `<td class="numeric-col tabular-nums">${formatInteger(account.stats.successCount)} / ${formatInteger(account.stats.failureCount)}</td>` +
        '</tr>'
      );
    })
    .join('');

  return (
    '<div class="table-wrap">' +
    '<table class="data-table" aria-label="Gói cước và Token-Credit theo tài khoản">' +
    '<thead><tr>' +
    '<th>Tài khoản</th>' +
    '<th>Trạng thái</th>' +
    '<th>Gói (Plan)</th>' +
    '<th class="numeric-col">Token Credit</th>' +
    '<th>Định tuyến</th>' +
    '<th class="numeric-col">Request</th>' +
    '<th class="numeric-col">OK / Lỗi</th>' +
    '</tr></thead>' +
    `<tbody>${rows}</tbody>` +
    '</table>' +
    '</div>'
  );
}

function renderNanoBananaPanel(status: DashboardNanoBananaStatus | undefined): string {
  if (status === undefined) {
    return '';
  }

  let badgeClass = 'badge--error';
  let dotClass = 'status-dot--error';
  let badgeText = 'Không kết nối';
  if (status.available) {
    badgeClass = 'badge--ok';
    dotClass = 'status-dot--ok';
    badgeText = 'Sẵn sàng';
  } else if (status.reachable && status.remainingToday === 0) {
    badgeClass = 'badge--warn';
    dotClass = 'status-dot--warn';
    badgeText = 'Hết lượt hôm nay';
  } else if (status.reachable) {
    badgeClass = 'badge--warn';
    dotClass = 'status-dot--warn';
    badgeText = 'Chưa sẵn sàng';
  }

  const quotaText =
    status.generationsToday !== null && status.dailyCap !== null
      ? `${formatInteger(status.remainingToday ?? 0)} / ${formatInteger(status.dailyCap)} lượt còn lại hôm nay (đã dùng ${formatInteger(status.generationsToday)})`
      : 'Chưa rõ hạn mức ngày';

  const cookieText = status.cookieConfigured ? 'Đã có cookie Firefox' : 'Thiếu cookie';
  const backendText = status.backend ?? 'gemini-web';
  const firefoxText =
    status.firefoxRunning === true
      ? 'Firefox: đang chạy'
      : status.firefoxRunning === false
        ? 'Firefox: KHÔNG chạy'
        : 'Firefox: chưa kiểm tra được';
  const reasonChip =
    status.unavailableReason !== undefined
      ? `<span class="badge badge--error mono">${escapeSafeText(status.unavailableReason)}</span>`
      : '';
  const lastGenText =
    status.lastGenerationSuccessAt != null
      ? `Tạo ảnh OK gần nhất: ${status.lastGenerationSuccessAt.slice(0, 19).replace('T', ' ')}`
      : status.lastGenerationFailureAt != null
        ? `Tạo ảnh lỗi gần nhất: ${status.lastGenerationFailureAt.slice(0, 19).replace('T', ' ')}`
        : 'Chưa có lần tạo ảnh thật trong phiên này';

  return (
    '<section class="panel" id="nano-banana-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Nano Banana (<code>nano-banana</code> · Cổng 8200)</h2>' +
    '<p class="panel-subtitle">Định tuyến qua cầu nối Gemini Web cục bộ (Firefox session, không dùng API key)</p>' +
    '</div>' +
    `<span class="badge ${badgeClass}" id="dashboard-nano-banana-status">` +
    `<span class="status-dot ${dotClass}" aria-hidden="true"></span>` +
    `${escapeSafeText(badgeText)}` +
    '</span>' +
    '</div>' +
    '<div class="pool-overview-chips">' +
    `<span class="badge badge--muted tabular-nums">${escapeSafeText(quotaText)}</span>` +
    `<span class="badge ${status.cookieConfigured ? 'badge--ok' : 'badge--error'}">${escapeSafeText(cookieText)}</span>` +
    `<span class="badge ${status.firefoxRunning === true ? 'badge--ok' : 'badge--error'}">${escapeSafeText(firefoxText)}</span>` +
    reasonChip +
    `<span class="badge badge--muted tabular-nums">${escapeSafeText(lastGenText)}</span>` +
    `<span class="badge badge--muted mono">${escapeSafeText(backendText)}</span>` +
    '</div>' +
    '</section>'
  );
}
function renderApiKeysPanel(state: DashboardHomeViewState): string {
  const newKeyBanner =
    state.newlyCreatedKey !== null
      ? '<div class="banner banner--ok" data-banner="new-api-key">' +
        '<div>' +
        '<strong>API Key mới (chỉ hiển thị một lần):</strong> ' +
        `<code class="mono">${escapeHtml(state.newlyCreatedKey)}</code>` +
        '</div>' +
        '<button type="button" class="btn btn--sm btn--primary" data-action="copy-new-key">' +
        'Sao chép key' +
        '</button>' +
        '</div>'
      : '';

  const keyErrorBanner =
    state.keyErrorMessage !== null
      ? `<div class="banner banner--error">${escapeSafeText(state.keyErrorMessage)}</div>`
      : '';

  const keyRows =
    state.apiKeys.length === 0
      ? '<p class="muted-text">Chưa có API key nào. Tạo key mới để gọi endpoint <code>/v1</code>.</p>'
      : '<div class="table-wrap">' +
        '<table class="data-table" aria-label="Danh sách API Keys">' +
        '<thead><tr>' +
        '<th>Nhãn</th>' +
        '<th>Key (che mật)</th>' +
        '<th>Trạng thái</th>' +
        '<th>Ngày tạo</th>' +
        '<th class="numeric-col">Thao tác</th>' +
        '</tr></thead>' +
        '<tbody>' +
        state.apiKeys
          .map((item) => {
            const label = escapeSafeText(item.label.trim().length > 0 ? item.label : 'Không tên');
            const maskedKey = `${escapeSafeText(item.prefix)}...${escapeSafeText(item.last4)}`;
            const isRevoked = item.revokedAt !== null;
            const statusHtml = isRevoked
              ? '<span class="badge badge--error">Đã thu hồi</span>'
              : '<span class="badge badge--ok">Đang hoạt động</span>';
            const actionHtml = isRevoked
              ? '<span class="muted-text">—</span>'
              : `<button type="button" class="btn btn--danger btn--sm" data-action="revoke-api-key" data-key-id="${escapeSafeText(item.id)}">Thu hồi</button>`;
            return (
              '<tr>' +
              `<td>${label}</td>` +
              `<td class="mono">${maskedKey}</td>` +
              `<td>${statusHtml}</td>` +
              `<td class="mono">${escapeSafeText(item.createdAt)}</td>` +
              `<td class="numeric-col">${actionHtml}</td>` +
              '</tr>'
            );
          })
          .join('') +
        '</tbody></table></div>';

  return (
    '<section class="panel" id="api-keys-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">API Keys (<code>m2a_</code>)</h2>' +
    '<p class="panel-subtitle">Quản lý khóa truy cập cục bộ cho API <code>/v1</code> (chỉ hiển thị metadata).</p>' +
    '</div>' +
    '</div>' +
    '<form class="inline-form" data-form="create-api-key" style="margin-bottom: 12px;">' +
    '<input type="text" name="label" class="input" placeholder="Nhãn API key (tuỳ chọn, VD: Local CLI)" maxlength="80" />' +
    '<button type="submit" class="btn btn--primary">Tạo API key</button>' +
    '</form>' +
    newKeyBanner +
    keyErrorBanner +
    keyRows +
    '</section>'
  );
}

/**
 * Renders only the live Telemetry HUD + Egress + Access Log region for partial DOM refreshes.
 */
export function renderDashboardTelemetryRegionHtml(state: DashboardHomeViewState): string {
  return renderTelemetryHudSectionHtml({
    telemetry: state.telemetry ?? null,
    egressRoutes: state.egressRoutes ?? [],
    activeRange: state.activeRange ?? '24h',
    liveEnabled: state.liveEnabled ?? true,
    syncing: state.syncing ?? false,
    syncFeedback: state.syncFeedback ?? null,
    restartConfirmOpen: state.restartConfirmOpen ?? false,
    restarting: state.restarting ?? false,
    draining: state.draining ?? false,
    drainJobsRemaining: state.drainJobsRemaining ?? 0,
    drainCancelling: state.drainCancelling ?? false,
    restartFeedback: state.restartFeedback ?? null,
    restartError: state.restartError ?? null,
  });
}

/**
 * Renders the complete Dashboard Home (`#/`) HTML using strict XSS-safe escaping.
 */
export function renderDashboardHomeHtml(state: DashboardHomeViewState): string {
  const { pool, cdp } = state.dashboard;
  const cdpIndicator = formatCdpIndicator(cdp.status);
  const overview = formatPoolOverview(pool);
  const stages = buildConnectionFlowStages(state.dashboard, state.accounts);

  const errorBanner =
    state.errorMessage !== null
      ? `<div class="banner banner--error">${escapeSafeText(state.errorMessage)}</div>`
      : '';

  const copyFeedbackHtml =
    state.copyFeedback !== null
      ? `<span class="badge badge--ok" data-copy-feedback>${escapeSafeText(state.copyFeedback)}</span>`
      : '';

  const flowStagesHtml = stages
    .map(
      (stage) =>
        '<div class="flow-stage">' +
        `<div class="flow-stage-step">${escapeSafeText(stage.step)}</div>` +
        `<div class="flow-stage-title">${escapeSafeText(stage.title)}</div>` +
        `<div class="flow-stage-detail">${escapeSafeText(stage.detail)}</div>` +
        `<div><span class="badge ${stage.badgeClass}">${escapeSafeText(stage.badgeText)}</span></div>` +
        '</div>',
    )
    .join('');

  return (
    errorBanner +
    '<section class="dashboard-top-row">' +
    '<div class="panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">BASE URL</h2>' +
    '<p class="panel-subtitle">Điểm cuối tương thích OpenAI API cục bộ</p>' +
    '</div>' +
    copyFeedbackHtml +
    '</div>' +
    '<div class="base-url-box">' +
    `<code class="base-url-value mono" id="dashboard-base-url">${escapeSafeText(state.baseUrl)}</code>` +
    '<button type="button" class="btn btn--primary btn--sm" data-action="copy-base-url">Sao chép</button>' +
    '</div>' +
    '</div>' +
    '<div class="panel cdp-status-card">' +
    '<div class="cdp-status-row">' +
    '<h2 class="panel-title">Trạng thái trình duyệt</h2>' +
    `<span class="badge ${cdpIndicator.badgeClass}" id="dashboard-cdp-status">` +
    `<span class="status-dot ${cdpIndicator.dotClass}" aria-hidden="true"></span>` +
    `${escapeSafeText(cdpIndicator.label)}` +
    '</span>' +
    '</div>' +
    `<p class="muted-text">${escapeSafeText(cdpIndicator.description)}</p>` +
    '</div>' +
    '</section>' +
    `<div id="telemetry-live-region">${renderDashboardTelemetryRegionHtml(state)}</div>` +
    '<section class="kpi-grid" aria-label="Thống kê nhanh">' +
    '<article class="kpi-card">' +
    '<span class="kpi-label">Tổng request</span>' +
    `<strong class="kpi-value tabular-nums">${formatInteger(pool.totalRequests)}</strong>` +
    `<span class="kpi-sub tabular-nums">Thành công ${overview.successRateText}</span>` +
    '</article>' +
    '<article class="kpi-card">' +
    '<span class="kpi-label">Tổng account</span>' +
    `<strong class="kpi-value tabular-nums">${formatInteger(pool.total)}</strong>` +
    `<span class="kpi-sub tabular-nums">Khỏe mạnh ${formatInteger(pool.healthy)} · Hết phiên ${formatInteger(pool.expired)}</span>` +
    '</article>' +
    '<article class="kpi-card">' +
    '<span class="kpi-label">Khả dụng</span>' +
    `<strong class="kpi-value kpi-value--ok tabular-nums">${formatInteger(pool.enabled)}</strong>` +
    '<span class="kpi-sub">Đang bật trong vòng quay LRU</span>' +
    '</article>' +
    '<article class="kpi-card">' +
    '<span class="kpi-label">Đã tắt</span>' +
    `<strong class="kpi-value kpi-value--muted tabular-nums">${formatInteger(pool.disabled)}</strong>` +
    '<span class="kpi-sub">Tạm dừng hoặc tự tắt khi chặn vùng</span>' +
    '</article>' +
    '</section>' +
    '<section class="panel" id="connection-flow-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Luồng kết nối</h2>' +
    '<p class="panel-subtitle">Pipeline định tuyến từ ứng dụng cục bộ qua Account Pool và Proxy tới Muse Upstream</p>' +
    '</div>' +
    '</div>' +
    `<div class="flow-diagram">${flowStagesHtml}</div>` +
    '</section>' +
    '<section class="panel" id="pool-overview-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Tổng quan Account Pool</h2>' +
    '<p class="panel-subtitle">Tình trạng khả dụng, tỷ lệ thành công và sức khỏe phiên</p>' +
    '</div>' +
    `<span class="badge ${pool.totalRequests > 0 && overview.progressPercent < 80 ? 'badge--warn' : 'badge--ok'} tabular-nums">${escapeSafeText(overview.successRateText)}</span>` +
    '</div>' +
    '<div class="pool-overview-summary">' +
    `<div class="pool-overview-line tabular-nums">${escapeSafeText(overview.summaryLine)}</div>` +
    '<div class="pool-overview-chips">' +
    `<span class="badge badge--ok tabular-nums">Khỏe mạnh: ${formatInteger(pool.healthy)}</span>` +
    `<span class="badge ${pool.expired > 0 ? 'badge--error' : 'badge--muted'} tabular-nums">Hết phiên: ${formatInteger(pool.expired)}</span>` +
    `<span class="badge badge--ok tabular-nums">Thành công: ${formatInteger(pool.totalSuccesses)}</span>` +
    `<span class="badge ${pool.totalFailures > 0 ? 'badge--warn' : 'badge--muted'} tabular-nums">Thất bại: ${formatInteger(pool.totalFailures)}</span>` +
    '</div>' +
    '</div>' +
    '<div class="progress-track" role="progressbar" ' +
    `aria-valuenow="${overview.progressPercent}" aria-valuemin="0" aria-valuemax="100">` +
    `<div class="progress-fill" style="width: ${overview.progressPercent}%"></div>` +
    '</div>' +
    '</section>' +
    renderNanoBananaPanel(state.dashboard.nanoBanana) +
    '<section class="panel" id="account-credits-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Plan &amp; Token-Credit theo tài khoản</h2>' +
    '<p class="panel-subtitle">Theo dõi nhanh gói dịch vụ và số dư token-credit từng tài khoản</p>' +
    '</div>' +
    `<span class="badge badge--muted tabular-nums">${formatInteger(state.accounts.length)} tài khoản</span>` +
    '</div>' +
    renderAccountsPlanTable(state.accounts) +
    '</section>' +
    renderApiKeysPanel(state)
  );
}

/** Minimal interactive DOM node contract used by {@link bindDashboardHomeEvents}. */
export interface DelegatedElementLike {
  getAttribute(name: string): string | null;
  closest?(selector: string): DelegatedElementLike | null;
  querySelector?(selector: string): { readonly value?: string } | null;
}

/** Minimal event-target root accepted by {@link bindDashboardHomeEvents}. */
export interface DelegatedEventRoot {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

function isDelegatedElement(value: unknown): value is DelegatedElementLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'getAttribute' in value &&
    typeof value.getAttribute === 'function'
  );
}

function isTelemetryRangeKey(value: string | null): value is TelemetryTimeRangeKey {
  return (
    value === 'today' ||
    value === '24h' ||
    value === '7d' ||
    value === '30d' ||
    value === 'all'
  );
}

/**
 * Attaches click and form-submit delegation on the Dashboard Home root element and returns
 * a cleanup function that detaches listeners cleanly.
 */
export function bindDashboardHomeEvents(
  container: DelegatedEventRoot,
  handlers: DashboardHomeActionHandlers,
): () => void {
  const onClick = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedElement(rawTarget)) {
      return;
    }
    const actionButton =
      typeof rawTarget.closest === 'function'
        ? rawTarget.closest('[data-action]')
        : rawTarget.getAttribute('data-action') !== null
          ? rawTarget
          : null;
    if (actionButton === null) {
      return;
    }
    const action = actionButton.getAttribute('data-action');
    if (action === 'copy-base-url') {
      void handlers.onCopyBaseUrl();
      return;
    }
    if (action === 'copy-new-key') {
      void handlers.onCopyNewApiKey();
      return;
    }
    if (action === 'revoke-api-key') {
      const keyId = actionButton.getAttribute('data-key-id');
      if (keyId !== null && keyId.length > 0) {
        void handlers.onRevokeApiKey(keyId);
      }
      return;
    }
    if (action === 'select-telemetry-range') {
      const range = actionButton.getAttribute('data-range');
      if (isTelemetryRangeKey(range)) {
        void handlers.onSelectTelemetryRange?.(range);
      }
      return;
    }
    if (action === 'toggle-live-telemetry') {
      handlers.onToggleLiveTelemetry?.();
      return;
    }
    if (action === 'sync-station') {
      void handlers.onSyncStation?.();
      return;
    }
    if (action === 'request-restart-station') {
      handlers.onRequestRestartStation?.();
      return;
    }
    if (action === 'confirm-restart-station') {
      void handlers.onConfirmRestartStation?.();
      return;
    }
    if (action === 'cancel-restart-station') {
      handlers.onCancelRestartStation?.();
      return;
    }
    if (action === 'cancel-drain-station') {
      void handlers.onCancelDrainStation?.();
    }
  };

  const onSubmit = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedElement(rawTarget)) {
      return;
    }
    if (rawTarget.getAttribute('data-form') !== 'create-api-key') {
      return;
    }
    event.preventDefault();
    const input =
      typeof rawTarget.querySelector === 'function'
        ? rawTarget.querySelector('input[name="label"]')
        : null;
    const label = typeof input?.value === 'string' ? input.value.trim() : '';
    void handlers.onCreateApiKey(label);
  };

  container.addEventListener('click', onClick);
  container.addEventListener('submit', onSubmit);

  return () => {
    container.removeEventListener('click', onClick);
    container.removeEventListener('submit', onSubmit);
  };
}
