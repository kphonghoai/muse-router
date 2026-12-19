import type {
  EgressRouteItem,
  TelemetryAccessLogItem,
  TelemetrySnapshotItem,
  TelemetryThroughputItem,
  TelemetryTimeRangeKey,
} from '../api-client.ts';
import { escapeSafeText, formatInteger } from '../dom-utils.ts';

/** Descriptor for a telemetry time-range filter pill. */
export interface TelemetryRangeOption {
  readonly key: TelemetryTimeRangeKey;
  readonly label: string;
}

/** Ordered time-range filter choices displayed in the Telemetry HUD header. */
export const TELEMETRY_RANGE_OPTIONS: readonly TelemetryRangeOption[] = [
  { key: 'today', label: 'Hôm nay' },
  { key: '24h', label: '24 giờ' },
  { key: '7d', label: '7 ngày' },
  { key: '30d', label: '30 ngày' },
  { key: 'all', label: 'Tất cả' },
];

/** Input state accepted by {@link renderTelemetryHudSectionHtml}. */
export interface TelemetrySectionRenderState {
  readonly telemetry: TelemetrySnapshotItem | null;
  readonly egressRoutes: readonly EgressRouteItem[];
  readonly activeRange: TelemetryTimeRangeKey;
  readonly liveEnabled: boolean;
  readonly syncing: boolean;
  readonly syncFeedback: string | null;
  readonly restartConfirmOpen: boolean;
  readonly restarting: boolean;
  readonly draining?: boolean;
  readonly drainJobsRemaining?: number;
  readonly drainCancelling?: boolean;
  readonly restartFeedback: string | null;
  readonly restartError: string | null;
}

/** Formats raw byte counts into compact human-readable tabular units. */
export function formatTelemetryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${mb < 10 ? mb.toFixed(2) : mb.toFixed(1)} MB`;
  }
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

/** Formats duration in milliseconds into compact readable telemetry units. */
export function formatTelemetryDuration(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) {
    return '—';
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  const totalSec = durationMs / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(1)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  return `${mins}m ${String(remSec).padStart(2, '0')}s`;
}

function formatCompactUtcTime(isoString: string | null): string {
  if (isoString === null) {
    return '—';
  }
  const parsed = Date.parse(isoString);
  if (!Number.isFinite(parsed)) {
    return escapeSafeText(isoString);
  }
  return new Date(parsed).toISOString().replace('T', ' ').slice(5, 19);
}

function formatRouteDisplay(route: string | null): string {
  if (route === null || route.trim().length === 0) {
    return '—';
  }
  const trimmed = route.trim();
  if (trimmed === 'direct') {
    return 'LA Direct';
  }
  if (trimmed === 'socks5://127.0.0.1:19002') {
    return 'Vancouver · :19002';
  }
  if (trimmed === 'socks5://127.0.0.1:19003') {
    return 'Tokyo · :19003';
  }
  if (trimmed === 'socks5://127.0.0.1:19004') {
    return 'Singapore · :19004';
  }
  if (trimmed === 'bridge:8200') {
    return 'Local Bridge · :8200';
  }
  return trimmed;
}

function formatJobTypeBadge(entry: TelemetryAccessLogItem): string {
  if (entry.jobType === 'video') {
    return '<span class="badge badge--amber mono">VIDEO</span>';
  }
  if (entry.jobType === 'nano-banana') {
    return '<span class="badge badge--cyan mono">NANO</span>';
  }
  if (entry.jobType === 'image') {
    return '<span class="badge badge--cyan mono">IMAGE</span>';
  }
  return '<span class="badge badge--muted mono">CHAT</span>';
}

function formatEntryStatusBadge(entry: TelemetryAccessLogItem): string {
  if (entry.status === 'completed') {
    return '<span class="badge badge--ok">Hoàn thành</span>';
  }
  if (entry.status === 'failed') {
    const codeSuffix =
      entry.errorCode !== null && entry.errorCode.trim().length > 0
        ? ` · ${escapeSafeText(entry.errorCode)}`
        : '';
    return `<span class="badge badge--error">Thất bại${codeSuffix}</span>`;
  }
  if (entry.status === 'in_progress') {
    return '<span class="badge badge--warn">Đang tạo</span>';
  }
  if (entry.status === 'queued') {
    return '<span class="badge badge--muted">Đang chờ</span>';
  }
  return '<span class="badge badge--muted">Đã hủy</span>';
}

function formatEgressStateBadge(route: EgressRouteItem): string {
  if (route.healthy) {
    const label =
      route.state === 'external'
        ? 'Cổng ngoài · OK'
        : route.state === 'direct'
          ? 'Direct · Sẵn sàng'
          : 'Khỏe mạnh';
    return `<span class="badge badge--ok"><span class="status-dot status-dot--ok" aria-hidden="true"></span>${escapeSafeText(label)}</span>`;
  }
  if (!route.needed && route.state === 'idle') {
    return '<span class="badge badge--muted"><span class="status-dot status-dot--muted" aria-hidden="true"></span>Chưa cần dùng</span>';
  }
  return `<span class="badge badge--error"><span class="status-dot status-dot--error" aria-hidden="true"></span>${escapeSafeText(route.state === 'starting' ? 'Đang khởi động' : 'Lỗi kết nối')}</span>`;
}

/**
 * Renders a lightweight, zero-dependency pure SVG HUD throughput chart combining
 * per-bucket job bars (amber/rose) and a cyan bandwidth polyline.
 */
export function renderThroughputChartSvg(throughput: TelemetryThroughputItem): string {
  const width = 680;
  const height = 152;
  const padLeft = 34;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 24;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const buckets = throughput.buckets;
  if (buckets.length === 0) {
    return '<div class="muted-text mono">Chưa có dữ liệu biểu đồ lưu lượng.</div>';
  }

  let maxJobs = 1;
  let maxBytes = 1024;
  for (const b of buckets) {
    if (b.jobs > maxJobs) {
      maxJobs = b.jobs;
    }
    if (b.bytes > maxBytes) {
      maxBytes = b.bytes;
    }
  }

  const slotWidth = plotW / buckets.length;
  const barWidth = Math.max(4, Math.min(18, slotWidth * 0.56));
  const baselineY = padTop + plotH;

  const gridLines = [0, 0.5, 1]
    .map((ratio) => {
      const y = Math.round((padTop + plotH * (1 - ratio)) * 10) / 10;
      const tickVal = Math.round(maxJobs * ratio);
      return (
        `<line x1="${padLeft}" y1="${y}" x2="${width - padRight}" y2="${y}" class="hud-chart-grid" />` +
        `<text x="${padLeft - 6}" y="${y + 3}" text-anchor="end" class="hud-chart-axis">${tickVal}</text>`
      );
    })
    .join('');

  const bars: string[] = [];
  const linePoints: string[] = [];
  const xLabels: string[] = [];

  for (let i = 0; i < buckets.length; i += 1) {
    const bucket = buckets[i];
    if (bucket === undefined) {
      continue;
    }
    const cx = padLeft + i * slotWidth + slotWidth / 2;
    const barX = Math.round((cx - barWidth / 2) * 10) / 10;
    const totalH = Math.round(((bucket.jobs / maxJobs) * plotH) * 10) / 10;
    const failedH = Math.round(((bucket.failed / maxJobs) * plotH) * 10) / 10;
    const okH = Math.max(0, totalH - failedH);

    if (okH > 0) {
      const okY = Math.round((baselineY - okH) * 10) / 10;
      bars.push(
        `<rect x="${barX}" y="${okY}" width="${barWidth}" height="${okH}" rx="2" class="hud-bar-ok"><title>${escapeSafeText(bucket.label)} · OK: ${bucket.ok}</title></rect>`,
      );
    }
    if (failedH > 0) {
      const failY = Math.round((baselineY - totalH) * 10) / 10;
      bars.push(
        `<rect x="${barX}" y="${failY}" width="${barWidth}" height="${failedH}" rx="2" class="hud-bar-fail"><title>${escapeSafeText(bucket.label)} · Lỗi: ${bucket.failed}</title></rect>`,
      );
    }
    if (bucket.jobs === 0) {
      bars.push(
        `<rect x="${barX}" y="${baselineY - 2}" width="${barWidth}" height="2" rx="1" class="hud-bar-idle" />`,
      );
    }

    const byteY = Math.round((baselineY - (bucket.bytes / maxBytes) * (plotH * 0.9)) * 10) / 10;
    linePoints.push(`${Math.round(cx * 10) / 10},${byteY}`);

    if (i === 0 || i === Math.floor(buckets.length / 2) || i === buckets.length - 1) {
      const anchor = i === 0 ? 'start' : i === buckets.length - 1 ? 'end' : 'middle';
      xLabels.push(
        `<text x="${Math.round(cx * 10) / 10}" y="${height - 5}" text-anchor="${anchor}" class="hud-chart-axis">${escapeSafeText(bucket.label)}</text>`,
      );
    }
  }

  const firstPoint = linePoints[0] ?? `${padLeft},${baselineY}`;
  const lastPoint = linePoints[linePoints.length - 1] ?? `${width - padRight},${baselineY}`;
  const firstX = firstPoint.split(',')[0] ?? String(padLeft);
  const lastX = lastPoint.split(',')[0] ?? String(width - padRight);
  const areaPoints = `${firstX},${baselineY} ${linePoints.join(' ')} ${lastX},${baselineY}`;

  return (
    `<svg class="hud-throughput-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Biểu đồ lưu lượng sống">` +
    '<defs>' +
    '<linearGradient id="hud-cyan-area" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0%" stop-color="var(--accent-cyan)" stop-opacity="0.28" />' +
    '<stop offset="100%" stop-color="var(--accent-cyan)" stop-opacity="0.02" />' +
    '</linearGradient>' +
    '</defs>' +
    gridLines +
    `<polygon points="${areaPoints}" fill="url(#hud-cyan-area)" />` +
    bars.join('') +
    `<polyline points="${linePoints.join(' ')}" fill="none" stroke="var(--accent-cyan)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />` +
    xLabels.join('') +
    '</svg>'
  );
}

function renderEgressRoutesTable(routes: readonly EgressRouteItem[]): string {
  if (routes.length === 0) {
    return '<p class="muted-text">Chưa có dữ liệu tuyến egress. Bấm Sync để kiểm tra.</p>';
  }

  const rows = routes
    .map((route) => {
      const ipDisplay =
        route.exitIp !== null && route.exitIp.trim().length > 0
          ? escapeSafeText(route.exitIp)
          : '<span class="muted-text">Chưa probe</span>';
      const countryDisplay =
        route.countryCode !== null
          ? `${escapeSafeText(route.countryCode)}${route.countryName !== null ? ` (${escapeSafeText(route.countryName)})` : ''}`
          : escapeSafeText(route.region);
      const pingDisplay =
        route.pingMs !== null && Number.isFinite(route.pingMs)
          ? `${formatInteger(route.pingMs)} ms`
          : '—';
      const errorHint =
        route.lastError !== null && route.lastError.trim().length > 0
          ? `<div class="table-subtext status-text-error">${escapeSafeText(route.lastError)}</div>`
          : '';

      return (
        '<tr>' +
        `<td data-label="Tuyến Egress"><strong>${escapeSafeText(route.name)}</strong><div class="table-subtext mono">${escapeSafeText(route.proxyUrl)}</div></td>` +
        `<td class="mono" data-label="IP thoát">${ipDisplay}</td>` +
        `<td data-label="Quốc gia / Vùng">${countryDisplay}</td>` +
        `<td data-label="Trạng thái">${formatEgressStateBadge(route)}${errorHint}</td>` +
        `<td class="numeric-col mono tabular-nums" data-label="Ping">${pingDisplay}</td>` +
        `<td class="numeric-col mono tabular-nums" data-label="Account">${formatInteger(route.accountCount)}</td>` +
        '</tr>'
      );
    })
    .join('');

  return (
    '<div class="table-wrap egress-table-wrap">' +
    '<table class="data-table egress-table" aria-label="Trạng thái tuyến egress">' +
    '<thead><tr>' +
    '<th>Tuyến Egress</th>' +
    '<th>IP thoát</th>' +
    '<th>Quốc gia / Vùng</th>' +
    '<th>Trạng thái</th>' +
    '<th class="numeric-col">Ping</th>' +
    '<th class="numeric-col">Account</th>' +
    '</tr></thead>' +
    `<tbody>${rows}</tbody>` +
    '</table>' +
    '</div>'
  );
}

function renderAccessLogTable(events: readonly TelemetryAccessLogItem[]): string {
  if (events.length === 0) {
    return '<p class="muted-text">Chưa có nhật ký truy cập/job trong khoảng thời gian đã chọn.</p>';
  }

  const rows = events
    .slice(0, 40)
    .map((entry) => {
      const accountText =
        entry.accountLabel !== null && entry.accountLabel.trim().length > 0
          ? escapeSafeText(entry.accountLabel)
          : entry.accountId !== null
            ? escapeSafeText(entry.accountId)
            : '—';
      const callerText =
        entry.caller !== null && entry.caller.trim().length > 0
          ? escapeSafeText(entry.caller)
          : '—';
      const routeText = escapeSafeText(formatRouteDisplay(entry.route));
      const durationText = formatTelemetryDuration(entry.durationMs);
      const sizeText = formatTelemetryBytes(entry.bytes);

      return (
        '<tr>' +
        `<td class="mono tabular-nums">${formatCompactUtcTime(entry.createdAt)}</td>` +
        `<td>${formatJobTypeBadge(entry)} <span class="table-subtext mono">${escapeSafeText(entry.model)}</span></td>` +
        `<td>${accountText}</td>` +
        `<td class="mono">${callerText}</td>` +
        `<td class="mono">${routeText}</td>` +
        `<td>${formatEntryStatusBadge(entry)}</td>` +
        `<td class="numeric-col mono tabular-nums">${durationText}<div class="table-subtext">${sizeText}</div></td>` +
        '</tr>'
      );
    })
    .join('');

  return (
    '<div class="table-wrap">' +
    '<table class="data-table" aria-label="Nhật ký truy cập và job trực tiếp">' +
    '<thead><tr>' +
    '<th>Thời gian</th>' +
    '<th>Loại job</th>' +
    '<th>Tài khoản xử lý</th>' +
    '<th>Người gọi</th>' +
    '<th>Tuyến egress</th>' +
    '<th>Trạng thái</th>' +
    '<th class="numeric-col">Thời lượng</th>' +
    '</tr></thead>' +
    `<tbody>${rows}</tbody>` +
    '</table>' +
    '</div>'
  );
}

/**
 * Renders the complete MuseProxy-style HUD telemetry, live throughput chart,
 * egress route matrix, Sync/Restart controls, and direct access/job log section.
 */
export function renderTelemetryHudSectionHtml(state: TelemetrySectionRenderState): string {
  const telemetry = state.telemetry;
  const summary = telemetry?.summary ?? {
    totalJobs: 0,
    successJobs: 0,
    failedJobs: 0,
    cancelledJobs: 0,
    activeJobs: 0,
    successRate: 0,
    videoCount: 0,
    videoCompleted: 0,
    videoFailed: 0,
    imageCount: 0,
    nanoBananaCount: 0,
    chatCount: 0,
    bytesTransferred: 0,
    bytesMethod: 'Đo thật từ media cục bộ (storage/media) và payload HTTP /v1',
  };

  const rangeTabsHtml = TELEMETRY_RANGE_OPTIONS.map((opt) => {
    const activeClass = state.activeRange === opt.key ? ' is-active' : '';
    return (
      `<button type="button" class="tab-btn${activeClass}" data-action="select-telemetry-range" data-range="${opt.key}" aria-pressed="${state.activeRange === opt.key ? 'true' : 'false'}">` +
      `${escapeSafeText(opt.label)}` +
      '</button>'
    );
  }).join('');

  const liveBadge = state.liveEnabled
    ? '<button type="button" class="btn btn--sm hud-live-pill is-live" data-action="toggle-live-telemetry" title="Tự cập nhật mỗi 4 giây"><span class="status-dot status-dot--ok hud-pulse" aria-hidden="true"></span>LIVE · 4s</button>'
    : '<button type="button" class="btn btn--sm hud-live-pill" data-action="toggle-live-telemetry" title="Bật tự cập nhật 4 giây">Tạm dừng</button>';

  const isDraining = state.draining === true;
  const drainJobsRemaining = state.drainJobsRemaining ?? 0;
  const drainCancelling = state.drainCancelling === true;
  const syncLabel = state.syncing ? 'Đang Sync...' : 'Sync tuyến & Pool';
  const syncDisabled = state.syncing || state.restarting || isDraining ? ' disabled' : '';
  const restartBtn = isDraining
    ? '<span class="action-group">' +
      `<button type="button" class="btn btn--danger btn--sm" data-action="draining-station" disabled>Đang Drain (${formatInteger(drainJobsRemaining)} job)</button>` +
      `<button type="button" class="btn btn--sm" data-action="cancel-drain-station"${drainCancelling ? ' disabled' : ''}>${drainCancelling ? 'Đang hủy...' : 'Hủy Drain'}</button>` +
      '</span>'
    : state.restartConfirmOpen && !state.restarting
      ? '<span class="action-group">' +
        '<button type="button" class="btn btn--danger btn--sm" data-action="confirm-restart-station">Xác nhận Restart</button>' +
        '<button type="button" class="btn btn--sm" data-action="cancel-restart-station">Hủy</button>' +
        '</span>'
      : `<button type="button" class="btn btn--danger btn--sm" data-action="request-restart-station"${state.restarting ? ' disabled' : ''}>${state.restarting ? 'Đang Restart...' : 'Restart Trạm'}</button>`;

  const feedbackBanners = [
    state.syncFeedback !== null
      ? `<div class="banner banner--info" data-banner="sync-feedback">${escapeSafeText(state.syncFeedback)}</div>`
      : '',
    state.restartFeedback !== null
      ? `<div class="banner banner--warn" data-banner="restart-feedback">${escapeSafeText(state.restartFeedback)}</div>`
      : '',
    state.restartError !== null
      ? `<div class="banner banner--error" data-banner="restart-error">${escapeSafeText(state.restartError)}</div>`
      : '',
  ].join('');

  const throughput = telemetry?.throughput;
  const throughputHtml =
    throughput !== undefined
      ? renderThroughputChartSvg(throughput)
      : '<p class="muted-text mono">Biểu đồ lưu lượng đang khởi tạo...</p>';

  const reqPerMinText =
    throughput !== undefined ? `${throughput.currentJobsPerMin.toFixed(1)} job/phút` : '0.0 job/phút';
  const bytesPerSecText =
    throughput !== undefined ? `${formatTelemetryBytes(throughput.currentBytesPerSec)}/s` : '0 B/s';
  const activeCountText =
    throughput !== undefined ? formatInteger(throughput.activeJobs) : '0';

  return (
    '<section class="hud-telemetry-deck" id="telemetry-deck" aria-label="Đo lường Trạm">' +
    '<div class="hud-deck-toolbar">' +
    '<div class="hud-deck-title-group">' +
    '<span class="hud-eyebrow mono">STATION TELEMETRY // HUD</span>' +
    `<div class="tab-group" role="tablist" aria-label="Khoảng thời gian thống kê">${rangeTabsHtml}</div>` +
    '</div>' +
    '<div class="action-group">' +
    liveBadge +
    `<button type="button" class="btn btn--primary btn--sm" data-action="sync-station"${syncDisabled}>${syncLabel}</button>` +
    restartBtn +
    '</div>' +
    '</div>' +
    feedbackBanners +
    '<div class="kpi-grid hud-kpi-grid" aria-label="Chỉ số đo lường Trạm">' +
    '<article class="kpi-card hud-kpi-card hud-kpi-card--amber">' +
    '<span class="kpi-label">Tổng lượt job</span>' +
    `<strong class="kpi-value mono tabular-nums" data-kpi="total-jobs">${formatInteger(summary.totalJobs)}</strong>` +
    `<span class="kpi-sub mono tabular-nums">Ảnh ${formatInteger(summary.imageCount)} · Nano ${formatInteger(summary.nanoBananaCount)} · Chat ${formatInteger(summary.chatCount)}</span>` +
    '</article>' +
    '<article class="kpi-card hud-kpi-card hud-kpi-card--cyan">' +
    '<span class="kpi-label">Tỷ lệ thành công</span>' +
    `<strong class="kpi-value kpi-value--cyan mono tabular-nums" data-kpi="success-rate">${summary.successRate.toFixed(1)}%</strong>` +
    `<span class="kpi-sub mono tabular-nums">OK ${formatInteger(summary.successJobs)} · Lỗi ${formatInteger(summary.failedJobs)} · Hủy ${formatInteger(summary.cancelledJobs)}</span>` +
    '</article>' +
    '<article class="kpi-card hud-kpi-card hud-kpi-card--amber">' +
    '<span class="kpi-label">Lượt render video</span>' +
    `<strong class="kpi-value mono tabular-nums" data-kpi="video-count">${formatInteger(summary.videoCount)}</strong>` +
    `<span class="kpi-sub mono tabular-nums">Xong ${formatInteger(summary.videoCompleted)} · Lỗi ${formatInteger(summary.videoFailed)} · Chạy ${formatInteger(summary.activeJobs)}</span>` +
    '</article>' +
    '<article class="kpi-card hud-kpi-card hud-kpi-card--cyan">' +
    '<span class="kpi-label">Dung lượng qua Trạm</span>' +
    `<strong class="kpi-value mono tabular-nums" data-kpi="bytes-transferred">${formatTelemetryBytes(summary.bytesTransferred)}</strong>` +
    `<span class="kpi-sub" title="${escapeSafeText(summary.bytesMethod)}">${escapeSafeText(summary.bytesMethod)}</span>` +
    '</article>' +
    '</div>' +
    '<div class="hud-split-grid">' +
    '<section class="panel hud-panel" id="throughput-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Lưu lượng sống (Throughput · 2 phút gần nhất)</h2>' +
    '<p class="panel-subtitle">Cột vàng/đỏ: số job mỗi 5s · Đường cyan: dung lượng truyền tải</p>' +
    '</div>' +
    '<div class="pool-overview-chips">' +
    `<span class="badge badge--amber mono tabular-nums">${reqPerMinText}</span>` +
    `<span class="badge badge--cyan mono tabular-nums">${bytesPerSecText}</span>` +
    `<span class="badge badge--muted mono tabular-nums">Đang chạy: ${activeCountText}</span>` +
    '</div>' +
    '</div>' +
    `<div class="hud-chart-wrap">${throughputHtml}</div>` +
    '</section>' +
    '<section class="panel hud-panel" id="egress-routes-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Trạng thái tuyến Egress (LA Direct &amp; Wireproxy)</h2>' +
    '<p class="panel-subtitle">LA direct + Vancouver (:19002) · Tokyo (:19003) · Singapore (:19004)</p>' +
    '</div>' +
    `<span class="badge badge--muted mono tabular-nums">${formatInteger(state.egressRoutes.filter((r) => r.healthy).length)}/${formatInteger(state.egressRoutes.length)} khỏe</span>` +
    '</div>' +
    renderEgressRoutesTable(state.egressRoutes) +
    '</section>' +
    '</div>' +
    '<section class="panel hud-panel" id="live-access-log-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Nhật ký truy cập &amp; Job trực tiếp</h2>' +
    '<p class="panel-subtitle">Theo dõi theo thời gian thực: thời gian, loại job, tài khoản, người gọi, tuyến egress, trạng thái, thời lượng</p>' +
    '</div>' +
    `<span class="badge badge--muted mono tabular-nums">${formatInteger(telemetry?.totalEvents ?? 0)} lượt trong bộ lọc</span>` +
    '</div>' +
    renderAccessLogTable(telemetry?.events ?? []) +
    '</section>' +
    '</section>'
  );
}
