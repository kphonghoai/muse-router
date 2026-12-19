import { AdminApiClient, type BatchStateResponse, type MaskedAccountItem } from '../api-client.ts';
import { escapeSafeText, formatInteger, sanitizeDisplayText } from '../dom-utils.ts';
import type { DelegatedEventRoot } from './dashboard-home.ts';

/** Canonical worker slot identifiers matching the reference Muse Router batch layout. */
export type BatchWorkerId = 'w0' | 'w1' | 'w2' | 'w3';

/** Ordered list of the 4 worker slots rendered on the `Tạo hàng loạt` screen. */
export const BATCH_WORKER_IDS: readonly BatchWorkerId[] = ['w0', 'w1', 'w2', 'w3'];

/** Supported aspect ratio options on the `Tạo hàng loạt` screen. */
export type BatchAspectRatio = '9:16' | '16:9' | '1:1';

/** Supported video duration options on the `Tạo hàng loạt` screen. */
export type BatchDurationOption = '6 giây' | '10 giây' | '15 giây';

/** Supported narration/caption language options on the `Tạo hàng loạt` screen. */
export type BatchLanguageOption = 'Tiếng Việt' | 'English';

/** Mutable format field keys supported by {@link updateBatchFormatOption}. */
export type BatchFormatField = 'aspectRatio' | 'duration' | 'language';

/** Select option descriptor rendered for a batch format control. */
export interface BatchFormatOptionItem<T extends string> {
  readonly value: T;
  readonly label: string;
}

/** Aspect ratio dropdown options initialized to reference default `9:16`. */
export const BATCH_ASPECT_RATIO_OPTIONS: readonly BatchFormatOptionItem<BatchAspectRatio>[] = [
  { value: '9:16', label: '9:16 (Dọc)' },
  { value: '16:9', label: '16:9 (Ngang)' },
  { value: '1:1', label: '1:1 (Vuông)' },
];

/** Duration dropdown options initialized to reference default `6 giây`. */
export const BATCH_DURATION_OPTIONS: readonly BatchFormatOptionItem<BatchDurationOption>[] = [
  { value: '6 giây', label: '6 giây' },
  { value: '10 giây', label: '10 giây' },
  { value: '15 giây', label: '15 giây' },
];

/** Language dropdown options initialized to reference default `Tiếng Việt`. */
export const BATCH_LANGUAGE_OPTIONS: readonly BatchFormatOptionItem<BatchLanguageOption>[] = [
  { value: 'Tiếng Việt', label: 'Tiếng Việt' },
  { value: 'English', label: 'English' },
];

/** Selected batch video format configuration stored in client UI state. */
export interface BatchFormatOptions {
  readonly aspectRatio: BatchAspectRatio;
  readonly duration: BatchDurationOption;
  readonly language: BatchLanguageOption;
}

/** Exact reference format defaults for `Tạo hàng loạt` (`9:16`, `6 giây`, `Tiếng Việt`). */
export const DEFAULT_BATCH_FORMAT_OPTIONS: BatchFormatOptions = {
  aspectRatio: '9:16',
  duration: '6 giây',
  language: 'Tiếng Việt',
};

/** Layout-only execution slot state paired with live Account Pool binding for a single worker. */
export interface BatchWorkerSlotState {
  readonly workerId: BatchWorkerId;
  readonly accountId: string;
  readonly status: 'idle';
}

/** Execution toolbar actions rendered on the `Tạo hàng loạt` screen. */
export type BatchEngineControlAction = 'start' | 'pause' | 'stop' | 'retry' | 'merge';

/** Initial account payload hydrated from `GET /admin/api/accounts` for the batch screen. */
export interface LoadedBatchPageData {
  readonly accounts: readonly MaskedAccountItem[];
  readonly errorMessage: string | null;
}

/** Complete interactive UI state for the `Tạo hàng loạt` (`#/batch`) page. */
export interface BatchPageState {
  readonly accounts: readonly MaskedAccountItem[];
  readonly workers: readonly BatchWorkerSlotState[];
  readonly topicText: string;
  readonly format: BatchFormatOptions;
  readonly engineNotice: string | null;
  readonly engineNoticeAction: BatchEngineControlAction | null;
  readonly refreshing: boolean;
  readonly errorMessage: string | null;
  readonly run: BatchStateResponse | null;
}

/** Interactive action callbacks wired by {@link bindBatchPageEvents}. */
export interface BatchPageActionHandlers {
  readonly onChangeWorkerAccount: (workerId: BatchWorkerId, accountId: string) => void;
  readonly onChangeTopicText: (topicText: string) => void;
  readonly onChangeFormatOption: (field: BatchFormatField, value: string) => void;
  readonly onTriggerEngineControl: (action: BatchEngineControlAction) => void;
  readonly onDismissEngineNotice: () => void;
  readonly onRefreshAccounts: () => Promise<void> | void;
}

/** Minimal queryable container contract accepted by {@link syncBatchTopicPreviewDom}. */
export interface BatchTopicPreviewContainer {
  querySelector?(selector: string): { textContent: string | null } | null;
}

function hasQuerySelector(value: unknown): value is BatchTopicPreviewContainer {
  return (
    typeof value === 'object' &&
    value !== null &&
    'querySelector' in value &&
    typeof value.querySelector === 'function'
  );
}

interface DelegatedControlLike {
  readonly value?: string;
  getAttribute(name: string): string | null;
  closest?(selector: string): DelegatedControlLike | null;
}

function isDelegatedControl(value: unknown): value is DelegatedControlLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'getAttribute' in value &&
    typeof value.getAttribute === 'function'
  );
}

function isBatchWorkerId(value: string | null): value is BatchWorkerId {
  return value === 'w0' || value === 'w1' || value === 'w2' || value === 'w3';
}

function isBatchFormatField(value: string | null): value is BatchFormatField {
  return value === 'aspectRatio' || value === 'duration' || value === 'language';
}

function isBatchAspectRatio(value: string): value is BatchAspectRatio {
  return value === '9:16' || value === '16:9' || value === '1:1';
}

function isBatchDurationOption(value: string): value is BatchDurationOption {
  return value === '6 giây' || value === '10 giây' || value === '15 giây';
}

function isBatchLanguageOption(value: string): value is BatchLanguageOption {
  return value === 'Tiếng Việt' || value === 'English';
}

function mapActionToEngineControl(action: string | null): BatchEngineControlAction | null {
  switch (action) {
    case 'batch-start':
      return 'start';
    case 'batch-pause':
      return 'pause';
    case 'batch-stop':
      return 'stop';
    case 'batch-retry':
      return 'retry';
    case 'batch-merge':
      return 'merge';
    default:
      return null;
  }
}

function countBoundWorkers(workers: readonly BatchWorkerSlotState[]): number {
  let count = 0;
  for (const slot of workers) {
    if (slot.accountId.length > 0) {
      count += 1;
    }
  }
  return count;
}

/**
 * Splits a multi-line topic list textarea into trimmed non-empty topic strings.
 */
export function parseTopicLines(rawText: string): string[] {
  return rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Returns the live count of non-empty topic lines entered in the topic list textarea.
 */
export function countValidTopics(rawText: string): number {
  return parseTopicLines(rawText).length;
}

/**
 * Formats client-side readiness guidance summarizing topic count and bound worker slots.
 */
export function formatBatchReadinessText(topicCount: number, boundWorkerCount: number): string {
  if (topicCount === 0) {
    return 'Nhập ít nhất 1 chủ đề (mỗi dòng 1 chủ đề) để chuẩn bị danh sách tạo hàng loạt.';
  }
  if (boundWorkerCount === 0) {
    return `Đã nhập ${formatInteger(topicCount)} chủ đề. Chọn ít nhất 1 tài khoản cho worker w0–w3.`;
  }
  return `Sẵn sàng ${formatInteger(topicCount)} chủ đề trên ${boundWorkerCount}/4 worker. Bấm Bắt đầu để render thật.`;
}

/**
 * Hydrates live pool accounts from `GET /admin/api/accounts` for the `w0`–`w3` worker dropdowns.
 */
export async function loadBatchPageData(apiClient: AdminApiClient): Promise<LoadedBatchPageData> {
  try {
    const response = await apiClient.listAccounts();
    const accounts = Array.isArray(response.accounts) ? response.accounts : [];
    return {
      accounts,
      errorMessage: null,
    };
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'Không thể tải danh sách tài khoản từ Account Pool.';
    return {
      accounts: [],
      errorMessage: sanitizeDisplayText(message),
    };
  }
}

/**
 * Constructs initial {@link BatchPageState} with 4 standby worker slots (`w0`–`w3`)
 * and exact reference format defaults (`9:16`, `6 giây`, `Tiếng Việt`).
 */
export function createBatchPageState(loaded: LoadedBatchPageData): BatchPageState {
  const workers: BatchWorkerSlotState[] = BATCH_WORKER_IDS.map((workerId) => ({
    workerId,
    accountId: '',
    status: 'idle',
  }));

  return {
    accounts: loaded.accounts,
    workers,
    topicText: '',
    format: { ...DEFAULT_BATCH_FORMAT_OPTIONS },
    engineNotice: null,
    engineNoticeAction: null,
    refreshing: false,
    errorMessage: loaded.errorMessage,
    run: null,
  };
}

/**
 * Updates the selected Account Pool binding for a single worker slot (`w0`–`w3`),
 * ignoring unknown account IDs cleanly.
 */
export function updateWorkerAccountBinding(
  state: BatchPageState,
  workerId: BatchWorkerId,
  accountId: string,
): BatchPageState {
  const trimmed = accountId.trim();
  const isValid =
    trimmed.length === 0 || state.accounts.some((account) => account.id === trimmed);
  if (!isValid) {
    return state;
  }

  return {
    ...state,
    workers: state.workers.map((slot) =>
      slot.workerId === workerId
        ? {
            ...slot,
            accountId: trimmed,
          }
        : slot,
    ),
  };
}

/**
 * Updates the multi-line topic textarea value in client UI state.
 */
export function updateBatchTopicText(state: BatchPageState, topicText: string): BatchPageState {
  return {
    ...state,
    topicText,
  };
}

/**
 * Updates a single batch format option (`aspectRatio`, `duration`, or `language`) in UI state.
 */
export function updateBatchFormatOption(
  state: BatchPageState,
  field: BatchFormatField,
  value: string,
): BatchPageState {
  if (field === 'aspectRatio' && isBatchAspectRatio(value)) {
    return {
      ...state,
      format: {
        ...state.format,
        aspectRatio: value,
      },
    };
  }
  if (field === 'duration' && isBatchDurationOption(value)) {
    return {
      ...state,
      format: {
        ...state.format,
        duration: value,
      },
    };
  }
  if (field === 'language' && isBatchLanguageOption(value)) {
    return {
      ...state,
      format: {
        ...state.format,
        language: value,
      },
    };
  }
  return state;
}

/**
 * Handles clicks on the layout-only batch execution controls (`Start` / `Pause` / `Stop` / `Retry`)
 * by surfacing an honest, non-destructive deferred-engine notice without faking jobs or clearing form state.
 */
export function triggerBatchEngineControl(
  state: BatchPageState,
  action: BatchEngineControlAction,
): BatchPageState {
  const topicCount = countValidTopics(state.topicText);
  const boundCount = countBoundWorkers(state.workers);
  const summary = `${formatInteger(topicCount)} chủ đề, ${boundCount}/4 worker, ${state.format.aspectRatio} · ${state.format.duration} · ${state.format.language}`;

  const actionVerbMap: Readonly<Record<BatchEngineControlAction, string>> = {
    start: 'bắt đầu chạy hàng loạt',
    pause: 'tạm dừng hàng đợi',
    stop: 'dừng hàng đợi',
    retry: 'thử lại tác vụ lỗi',
    merge: 'ghép clip thành 1 MP4',
  };

  return {
    ...state,
    engineNoticeAction: action,
    engineNotice:
      `Chưa thể ${actionVerbMap[action]}: động cơ thực thi batch (batch_engine) được lên kế hoạch cho track tiếp theo. ` +
      `Toàn bộ cấu hình hiện tại (${summary}) vẫn được giữ nguyên và không có tác vụ video giả nào được tạo.`,
  };
}

/**
 * Dismisses the deferred-engine informational banner while keeping all form inputs intact.
 */
export function dismissBatchEngineNotice(state: BatchPageState): BatchPageState {
  return {
    ...state,
    engineNotice: null,
    engineNoticeAction: null,
  };
}

/**
 * Refreshes Account Pool options for `w0`–`w3` dropdowns while preserving still-valid worker selections
 * and all operator form inputs.
 */
export async function refreshBatchPageAccounts(
  apiClient: AdminApiClient,
  state: BatchPageState,
  onStateChange?: (nextState: BatchPageState) => void,
): Promise<BatchPageState> {
  const loadingState: BatchPageState = {
    ...state,
    refreshing: true,
    errorMessage: null,
  };
  onStateChange?.(loadingState);

  const loaded = await loadBatchPageData(apiClient);
  const validAccountIds = new Set(loaded.accounts.map((account) => account.id));
  const preservedWorkers = state.workers.map((slot) => ({
    ...slot,
    accountId: validAccountIds.has(slot.accountId) ? slot.accountId : '',
  }));

  const refreshedState: BatchPageState = {
    ...state,
    accounts: loaded.accounts,
    workers: preservedWorkers,
    refreshing: false,
    errorMessage: loaded.errorMessage,
    run: null,
  };
  onStateChange?.(refreshedState);
  return refreshedState;
}

/**
 * Updates live topic count and readiness DOM nodes in-place without re-rendering the `<textarea>`,
 * preserving cursor position in live browsers. Returns `false` when live nodes are unavailable.
 */
export function syncBatchTopicPreviewDom(
  container: BatchTopicPreviewContainer | DelegatedEventRoot,
  state: BatchPageState,
): boolean {
  if (!hasQuerySelector(container) || typeof container.querySelector !== 'function') {
    return false;
  }
  const countNode = container.querySelector('[data-batch-topic-count]');
  const readinessNode = container.querySelector('[data-batch-readiness]');
  const queueTotalNode = container.querySelector('[data-batch-queue-total]');
  if (countNode === null && readinessNode === null && queueTotalNode === null) {
    return false;
  }

  const topicCount = countValidTopics(state.topicText);
  const boundCount = countBoundWorkers(state.workers);
  if (countNode !== null) {
    countNode.textContent = `${formatInteger(topicCount)} chủ đề`;
  }
  if (readinessNode !== null) {
    readinessNode.textContent = formatBatchReadinessText(topicCount, boundCount);
  }
  if (queueTotalNode !== null) {
    queueTotalNode.textContent = `0 / ${formatInteger(topicCount)} hoàn tất`;
  }
  return true;
}

function renderSelectOptions<T extends string>(
  options: readonly BatchFormatOptionItem<T>[],
  selectedValue: T,
): string {
  return options
    .map((opt) => {
      const selectedAttr = opt.value === selectedValue ? ' selected' : '';
      return `<option value="${escapeSafeText(opt.value)}"${selectedAttr}>${escapeSafeText(opt.label)}</option>`;
    })
    .join('');
}

function renderWorkerCardHtml(
  slot: BatchWorkerSlotState,
  accounts: readonly MaskedAccountItem[],
): string {
  const selectedAccount = accounts.find((account) => account.id === slot.accountId) ?? null;

  const accountOptionsHtml = [
    `<option value=""${slot.accountId === '' ? ' selected' : ''}>— Chọn tài khoản —</option>`,
    ...accounts.map((account) => {
      const statusText = account.enabled ? 'Khả dụng' : 'Đã tắt';
      const routeText = account.proxyId === 'direct' ? 'trực tiếp' : 'proxy';
      const selectedAttr = slot.accountId === account.id ? ' selected' : '';
      return (
        `<option value="${escapeSafeText(account.id)}"${selectedAttr}>` +
        `${escapeSafeText(account.label)} (${statusText} · ${routeText})` +
        '</option>'
      );
    }),
  ].join('');

  const bindingDetailHtml =
    selectedAccount !== null
      ? `<div class="table-subtext">Đã gắn: <strong>${escapeSafeText(selectedAccount.label)}</strong> · ${selectedAccount.enabled ? '<span class="status-text-ok">Khả dụng</span>' : '<span class="status-text-error">Đã tắt</span>'}</div>`
      : accounts.length === 0
        ? '<div class="table-subtext">Chưa có tài khoản trong pool · <a class="batch-inline-link" href="#/accounts">Mở Account Pool</a></div>'
        : '<div class="table-subtext">Chưa gắn tài khoản cho worker này.</div>';

  return (
    `<article class="batch-worker-card" data-worker-card="${slot.workerId}">` +
    '<div class="batch-worker-header">' +
    `<span class="badge badge--muted mono">${slot.workerId}</span>` +
    `<span class="badge badge--muted" data-worker-status="${slot.workerId}">Chờ (Standby)</span>` +
    '</div>' +
    '<div class="form-field">' +
    `<label class="form-label" for="batch-worker-select-${slot.workerId}">Tài khoản gắn kết</label>` +
    `<select id="batch-worker-select-${slot.workerId}" class="select select--compact" data-worker-account="${slot.workerId}" aria-label="Tài khoản cho worker ${slot.workerId}">` +
    accountOptionsHtml +
    '</select>' +
    '</div>' +
    bindingDetailHtml +
    '<div class="batch-worker-progress">' +
    '<div class="progress-track" aria-hidden="true"><div class="progress-fill" style="width: 0%"></div></div>' +
    '<div class="table-subtext tabular-nums">0% · Đang ở chế độ chờ (layout)</div>' +
    '</div>' +
    '</article>'
  );
}

/**
 * Renders the full `Tạo hàng loạt` (`#/batch`) screen matching the reference Muse Router board:
 * 4 worker cards (`w0`–`w3`) with live account dropdowns, topic list with live counter,
 * format options (`9:16`, `6 giây`, `Tiếng Việt`), execution toolbar with honest deferred-engine guard,
 * and reserved batch queue progress / output gallery panel.
 */
export function renderBatchPageHtml(state: BatchPageState): string {
  const topicCount = countValidTopics(state.topicText);
  const boundWorkerCount = countBoundWorkers(state.workers);
  const enabledAccountsCount = state.accounts.filter((account) => account.enabled).length;
  const readinessText = formatBatchReadinessText(topicCount, boundWorkerCount);

  const errorBanner =
    state.errorMessage !== null
      ? `<div class="banner banner--error" data-banner="batch-error">${escapeSafeText(state.errorMessage)}</div>`
      : '';

  const engineNoticeBanner =
    state.engineNotice !== null
      ? '<div class="banner banner--info" data-banner="batch-engine-deferred" role="status">' +
        `<span>${escapeSafeText(state.engineNotice)}</span>` +
        '<button type="button" class="btn btn--sm" data-action="dismiss-batch-notice">Đóng</button>' +
        '</div>'
      : '';

  const refreshLabel = state.refreshing ? 'Đang tải...' : 'Làm mới account';
  const refreshDisabledAttr = state.refreshing ? ' disabled' : '';

  const workerCardsHtml = state.workers
    .map((slot) => renderWorkerCardHtml(slot, state.accounts))
    .join('');

  const topicBadgeClass = topicCount > 0 ? 'badge--ok' : 'badge--muted';

  return (
    errorBanner +
    engineNoticeBanner +
    '<section class="panel" id="batch-header-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Tạo hàng loạt</h2>' +
    `<p class="panel-subtitle tabular-nums">4 worker (w0–w3) · ${boundWorkerCount} / 4 worker đã gắn tài khoản · ${formatInteger(enabledAccountsCount)} / ${formatInteger(state.accounts.length)} tài khoản khả dụng</p>` +
    '</div>' +
    '<div class="action-group" role="toolbar" aria-label="Điều khiển tạo hàng loạt">' +
    '<button type="button" class="btn btn--primary btn--sm" data-action="batch-start">Bắt đầu</button>' +
    '<button type="button" class="btn btn--sm" data-action="batch-pause">Tạm dừng</button>' +
    '<button type="button" class="btn btn--danger btn--sm" data-action="batch-stop">Dừng</button>' +
    '<button type="button" class="btn btn--sm" data-action="batch-retry">Thử lại</button>' +
    '<button type="button" class="btn btn--primary btn--sm" data-action="batch-merge">Ghép clip 1 chạm</button>' +
    '<a class="btn btn--sm" href="/admin/api/batch/export.csv" download>Xuất CSV</a>' +
    `<button type="button" class="btn btn--sm" data-action="refresh-batch-accounts"${refreshDisabledAttr}>${refreshLabel}</button>` +
    '</div>' +
    '</div>' +
    '<div class="batch-workers-grid" data-region="batch-workers">' +
    workerCardsHtml +
    '</div>' +
    '</section>' +
    '<div class="batch-config-grid">' +
    '<section class="panel" id="batch-topics-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h3 class="panel-title">Danh sách chủ đề</h3>' +
    '<p class="panel-subtitle">Nhập mỗi dòng một chủ đề video (tự động bỏ qua dòng trống).</p>' +
    '</div>' +
    `<span class="badge ${topicBadgeClass} tabular-nums" data-batch-topic-count>${formatInteger(topicCount)} chủ đề</span>` +
    '</div>' +
    '<div class="form-stack">' +
    `<textarea class="textarea batch-topics-textarea" rows="7" name="batchTopics" data-input="batch-topics" aria-label="Danh sách chủ đề" placeholder="Ví dụ:&#10;Cà phê sáng phố cổ Hà Nội&#10;Hoàng hôn trên bãi biển Phú Quốc&#10;Đường phố Sài Gòn về đêm">${escapeSafeText(state.topicText)}</textarea>` +
    `<p class="field-hint" data-batch-readiness>${escapeSafeText(readinessText)}</p>` +
    '</div>' +
    '</section>' +
    '<section class="panel" id="batch-format-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h3 class="panel-title">Tùy chọn định dạng</h3>' +
    '<p class="panel-subtitle">Mặc định tham chiếu: 9:16 · 6 giây · Tiếng Việt</p>' +
    '</div>' +
    '<span class="badge badge--muted">Cấu hình đầu ra</span>' +
    '</div>' +
    '<div class="form-stack">' +
    '<div class="form-field">' +
    '<label class="form-label" for="batch-format-aspect">Tỷ lệ khung hình</label>' +
    `<select id="batch-format-aspect" class="select" data-batch-format="aspectRatio" aria-label="Tỷ lệ khung hình">${renderSelectOptions(BATCH_ASPECT_RATIO_OPTIONS, state.format.aspectRatio)}</select>` +
    '</div>' +
    '<div class="form-field">' +
    '<label class="form-label" for="batch-format-duration">Thời lượng</label>' +
    `<select id="batch-format-duration" class="select" data-batch-format="duration" aria-label="Thời lượng">${renderSelectOptions(BATCH_DURATION_OPTIONS, state.format.duration)}</select>` +
    '</div>' +
    '<div class="form-field">' +
    '<label class="form-label" for="batch-format-language">Ngôn ngữ</label>' +
    `<select id="batch-format-language" class="select" data-batch-format="language" aria-label="Ngôn ngữ">${renderSelectOptions(BATCH_LANGUAGE_OPTIONS, state.format.language)}</select>` +
    '</div>' +
    `<p class="field-hint mono">Đang chọn: ${escapeSafeText(state.format.aspectRatio)} · ${escapeSafeText(state.format.duration)} · ${escapeSafeText(state.format.language)}</p>` +
    '</div>' +
    '</section>' +
    '</div>' +
    '<section class="panel" id="batch-queue-panel" data-region="batch-queue-output">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h3 class="panel-title">Tiến độ hàng đợi &amp; Kết quả xuất</h3>' +
    '<p class="panel-subtitle">Động cơ batch chạy thật: mỗi worker render chủ đề được giao bằng đúng tài khoản đã gắn, song song giữa các worker.</p>' +
    '</div>' +
    `<span class="badge ${state.run !== null && state.run.status === 'running' ? 'badge--ok' : 'badge--muted'}" data-batch-run-status>${state.run === null ? 'Chưa chạy' : escapeSafeText(state.run.status)}</span>` +
    '</div>' +
    renderBatchQueueHtml(state) +
    '</section>'
  );
}

function renderBatchQueueHtml(state: BatchPageState): string {
  const run = state.run;
  if (run === null || run.total === 0) {
    const topicCount = countValidTopics(state.topicText);
    return '<div class="batch-queue-metrics">' +
      `<span class="badge badge--muted tabular-nums" data-batch-queue-total>0 / ${formatInteger(topicCount)} hoàn tất</span>` +
      '<span class="badge badge--muted tabular-nums">0 đang xử lý</span>' +
      '<span class="badge badge--muted tabular-nums">0 lỗi</span></div>' +
      '<div class="batch-output-placeholder"><p class="muted-text">Chưa có lượt chạy nào. Gắn tài khoản cho worker, nhập chủ đề rồi bấm Bắt đầu.</p></div>';
  }
  const pct = run.total > 0 ? Math.round(((run.completed + run.failed) / run.total) * 100) : 0;
  const statusText: Record<string, string> = {
    queued: 'Đang chờ', running: 'Đang render', completed: 'Hoàn tất', failed: 'Lỗi', cancelled: 'Đã hủy',
  };
  const itemsHtml = run.items.map((item) => {
    const video = item.videoUrl !== null
      ? `<div><video controls preload="metadata" style="max-width:220px;width:100%;border-radius:8px" src="${escapeSafeText(item.videoUrl)}"></video> <a class="batch-inline-link" href="${escapeSafeText(item.videoUrl)}" download>Tải video</a></div>`
      : '';
    const err = item.error !== null ? `<div class="table-subtext status-text-error">${escapeSafeText(item.error)}</div>` : '';
    return `<article class="batch-worker-card" data-batch-item="${escapeSafeText(item.workerId)}">` +
      `<div class="batch-worker-header"><span class="badge badge--muted mono">${escapeSafeText(item.workerId)}</span>` +
      `<span class="badge ${item.status === 'completed' ? 'badge--ok' : 'badge--muted'}">${escapeSafeText(statusText[item.status] ?? item.status)}</span></div>` +
      `<p><strong>${escapeSafeText(item.topic)}</strong></p>` +
      `<div class="table-subtext">${escapeSafeText(item.accountLabel ?? item.accountId)}</div>` + err + video + '</article>';
  }).join('');
  return '<div class="batch-queue-metrics">' +
    `<span class="badge badge--muted tabular-nums" data-batch-queue-total>${run.completed} / ${run.total} hoàn tất</span>` +
    `<span class="badge badge--muted tabular-nums">${run.running} đang xử lý</span>` +
    `<span class="badge badge--muted tabular-nums">${run.failed} lỗi</span></div>` +
    `<div class="progress-track" aria-hidden="true"><div class="progress-fill" style="width: ${pct}%"></div></div>` +
    `<div class="batch-workers-grid" data-region="batch-results">${itemsHtml}</div>`;
}

/**
 * Attaches delegated `click`, `change`, and `input` listeners for the `Tạo hàng loạt` page
 * and returns a cleanup function.
 */
export function bindBatchPageEvents(
  container: DelegatedEventRoot,
  handlers: BatchPageActionHandlers,
): () => void {
  const onClick = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    const trigger =
      typeof rawTarget.closest === 'function'
        ? rawTarget.closest('[data-action]')
        : rawTarget.getAttribute('data-action') !== null
          ? rawTarget
          : null;
    if (trigger === null) {
      return;
    }

    const action = trigger.getAttribute('data-action');
    const engineAction = mapActionToEngineControl(action);
    if (engineAction !== null) {
      handlers.onTriggerEngineControl(engineAction);
      return;
    }
    if (action === 'dismiss-batch-notice') {
      handlers.onDismissEngineNotice();
      return;
    }
    if (action === 'refresh-batch-accounts') {
      void handlers.onRefreshAccounts();
    }
  };

  const onChange = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    const workerAttr = rawTarget.getAttribute('data-worker-account');
    if (isBatchWorkerId(workerAttr)) {
      handlers.onChangeWorkerAccount(
        workerAttr,
        typeof rawTarget.value === 'string' ? rawTarget.value : '',
      );
      return;
    }
    const formatAttr = rawTarget.getAttribute('data-batch-format');
    if (isBatchFormatField(formatAttr)) {
      handlers.onChangeFormatOption(
        formatAttr,
        typeof rawTarget.value === 'string' ? rawTarget.value : '',
      );
    }
  };

  const onInput = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    if (rawTarget.getAttribute('data-input') === 'batch-topics') {
      handlers.onChangeTopicText(typeof rawTarget.value === 'string' ? rawTarget.value : '');
    }
  };

  container.addEventListener('click', onClick);
  container.addEventListener('change', onChange);
  container.addEventListener('input', onInput);

  return () => {
    container.removeEventListener('click', onClick);
    container.removeEventListener('change', onChange);
    container.removeEventListener('input', onInput);
  };
}
