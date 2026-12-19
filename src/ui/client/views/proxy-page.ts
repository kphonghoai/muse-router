import {
  AdminApiClient,
  AdminApiError,
  type MaskedProxyItem,
  type ProxyTestAllResponse,
} from '../api-client.ts';
import { escapeSafeText, formatInteger, sanitizeDisplayText } from '../dom-utils.ts';
import {
  formatProxyCredentialDisplay,
  formatProxyTestResult,
} from '../formatters/proxy-result-format.ts';
import type { DelegatedEventRoot } from './dashboard-home.ts';
import {
  type ProxyFormMode,
  type ProxyFormsState,
  type SingleProxyFormValues,
  createInitialProxyFormsState,
  renderProxyFormsHtml,
} from './proxy-forms.ts';

/** Loaded data bundle fetched for the Proxy Management (`#/proxies`) page. */
export interface LoadedProxyPageData {
  readonly proxies: readonly MaskedProxyItem[];
  readonly backendUnavailable: boolean;
  readonly errorMessage: string | null;
}

/** Aggregate batch summary displayed after running `Test tất cả`. */
export interface ProxyTestAllSummaryState {
  readonly total: number;
  readonly ok: number;
  readonly failed: number;
}

/** Delete confirmation dialog state for removing a registered HTTP proxy. */
export interface ProxyDeleteConfirmationState {
  readonly proxyId: string;
  readonly displayName: string;
  readonly assignedAccountCount: number;
}

/** Complete interactive view state for the Proxy Management (`#/proxies`) page. */
export interface ProxyPageState {
  readonly proxies: readonly MaskedProxyItem[];
  readonly backendUnavailable: boolean;
  readonly forms: ProxyFormsState;
  readonly testingProxyIds: ReadonlySet<string>;
  readonly testingAll: boolean;
  readonly testAllSummary: ProxyTestAllSummaryState | null;
  readonly deletingProxyIds: ReadonlySet<string>;
  readonly deleteConfirm: ProxyDeleteConfirmationState | null;
  readonly errorMessage: string | null;
}

/** Interactive action callbacks wired by {@link bindProxyPageEvents}. */
export interface ProxyPageActionHandlers {
  readonly onSwitchFormMode: (mode: ProxyFormMode) => void;
  readonly onSubmitSingleProxy: (values: SingleProxyFormValues) => Promise<void> | void;
  readonly onSubmitBulkProxies: (bulkText: string) => Promise<void> | void;
  readonly onTestSingleProxy: (proxyId: string) => Promise<void> | void;
  readonly onTestAllProxies: () => Promise<void> | void;
  readonly onRequestDeleteProxy: (
    proxyId: string,
    displayName: string,
    assignedAccountCount: number,
  ) => void;
  readonly onConfirmDeleteProxy: (proxyId: string) => Promise<void> | void;
  readonly onCancelDeleteProxy: () => void;
}

interface DelegatedFormFieldLike {
  readonly value?: string;
}

interface DelegatedControlLike {
  readonly value?: string;
  getAttribute(name: string): string | null;
  closest?(selector: string): DelegatedControlLike | null;
  querySelector?(selector: string): DelegatedFormFieldLike | null;
}

function isDelegatedControl(value: unknown): value is DelegatedControlLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'getAttribute' in value &&
    typeof value.getAttribute === 'function'
  );
}

function readFormField(form: DelegatedControlLike, selector: string, fallback: string = ''): string {
  if (typeof form.querySelector !== 'function') {
    return fallback;
  }
  const node = form.querySelector(selector);
  return typeof node?.value === 'string' ? node.value : fallback;
}

function extractTestAllSummary(response: ProxyTestAllResponse): ProxyTestAllSummaryState {
  if (response.summary !== undefined) {
    return {
      total: response.summary.total,
      ok: response.summary.ok,
      failed: response.summary.failed,
    };
  }
  const total = response.testedCount ?? response.results.length;
  const ok =
    response.okCount ??
    response.results.filter((entry) => entry.proxy.lastTest?.status === 'ok').length;
  const failed =
    response.failedCount ??
    response.results.filter((entry) => entry.proxy.lastTest?.status === 'failed').length;
  return { total, ok, failed };
}

/**
 * Loads registered HTTP proxies from `GET /admin/api/proxies`.
 * Gracefully detects `404`/`501` when the proxy backend is not yet mounted so the UI renders
 * an honest unavailable state without crashing.
 */
export async function loadProxyPageData(apiClient: AdminApiClient): Promise<LoadedProxyPageData> {
  try {
    const response = await apiClient.listProxies();
    const proxies = Array.isArray(response.proxies) ? response.proxies : [];
    return {
      proxies,
      backendUnavailable: false,
      errorMessage: null,
    };
  } catch (error: unknown) {
    if (error instanceof AdminApiError && (error.statusCode === 404 || error.statusCode === 501)) {
      return {
        proxies: [],
        backendUnavailable: true,
        errorMessage: null,
      };
    }
    const reason = error instanceof Error ? error.message : 'Không thể tải danh sách proxy.';
    return {
      proxies: [],
      backendUnavailable: false,
      errorMessage: sanitizeDisplayText(reason),
    };
  }
}

/**
 * Constructs initial {@link ProxyPageState} from loaded API data.
 */
export function createProxyPageState(loaded: LoadedProxyPageData): ProxyPageState {
  return {
    proxies: loaded.proxies,
    backendUnavailable: loaded.backendUnavailable,
    forms: createInitialProxyFormsState(),
    testingProxyIds: new Set<string>(),
    testingAll: false,
    testAllSummary: null,
    deletingProxyIds: new Set<string>(),
    deleteConfirm: null,
    errorMessage: loaded.errorMessage,
  };
}

/**
 * Executes a single proxy connectivity test (`POST /admin/api/proxies/:id/test`) with visible
 * in-progress row state and updates the proxy record on completion or error.
 */
export async function testSingleProxy(
  apiClient: AdminApiClient,
  state: ProxyPageState,
  proxyId: string,
  onStateChange?: (nextState: ProxyPageState) => void,
): Promise<ProxyPageState> {
  const nextTesting = new Set(state.testingProxyIds);
  nextTesting.add(proxyId);

  const inProgressState: ProxyPageState = {
    ...state,
    testingProxyIds: nextTesting,
    errorMessage: null,
  };
  onStateChange?.(inProgressState);

  try {
    const outcome = await apiClient.testProxy(proxyId);
    const clearedTesting = new Set(inProgressState.testingProxyIds);
    clearedTesting.delete(proxyId);

    const updatedProxy: MaskedProxyItem =
      outcome.proxy.lastTest !== null || outcome.result === undefined
        ? outcome.proxy
        : { ...outcome.proxy, lastTest: outcome.result };

    const doneState: ProxyPageState = {
      ...inProgressState,
      proxies: inProgressState.proxies.map((proxy) =>
        proxy.id === proxyId
          ? {
              ...updatedProxy,
              assignedAccountCount: updatedProxy.assignedAccountCount ?? proxy.assignedAccountCount,
            }
          : proxy,
      ),
      testingProxyIds: clearedTesting,
      errorMessage: null,
    };
    onStateChange?.(doneState);
    return doneState;
  } catch (error: unknown) {
    const clearedTesting = new Set(inProgressState.testingProxyIds);
    clearedTesting.delete(proxyId);
    const reason =
      error instanceof Error ? error.message : 'Không thể kiểm tra kết nối proxy.';

    const failedState: ProxyPageState = {
      ...inProgressState,
      testingProxyIds: clearedTesting,
      errorMessage: sanitizeDisplayText(reason),
    };
    onStateChange?.(failedState);
    return failedState;
  }
}

/**
 * Executes batch connectivity testing for all registered proxies via
 * `POST /admin/api/proxies/test-all` with visible progress state and row-by-row updates.
 */
export async function testAllProxiesBatch(
  apiClient: AdminApiClient,
  state: ProxyPageState,
  onStateChange?: (nextState: ProxyPageState) => void,
): Promise<ProxyPageState> {
  const allTestingIds = new Set(state.proxies.map((proxy) => proxy.id));
  const inProgressState: ProxyPageState = {
    ...state,
    testingAll: true,
    testingProxyIds: allTestingIds,
    testAllSummary: null,
    errorMessage: null,
  };
  onStateChange?.(inProgressState);

  try {
    const outcome = await apiClient.testAllProxies();
    const updatedById = new Map<string, MaskedProxyItem>();
    for (const entry of outcome.results) {
      const merged: MaskedProxyItem =
        entry.proxy.lastTest !== null || entry.result === undefined
          ? entry.proxy
          : { ...entry.proxy, lastTest: entry.result };
      updatedById.set(merged.id, merged);
    }

    const nextProxies = inProgressState.proxies.map((existing) => {
      const updated = updatedById.get(existing.id);
      if (updated === undefined) {
        return existing;
      }
      return {
        ...updated,
        assignedAccountCount: updated.assignedAccountCount ?? existing.assignedAccountCount,
      };
    });

    const summary = extractTestAllSummary(outcome);
    const doneState: ProxyPageState = {
      ...inProgressState,
      proxies: nextProxies,
      testingAll: false,
      testingProxyIds: new Set<string>(),
      testAllSummary: summary,
      errorMessage: null,
    };
    onStateChange?.(doneState);
    return doneState;
  } catch (error: unknown) {
    const reason =
      error instanceof Error ? error.message : 'Không thể chạy kiểm tra toàn bộ proxy.';
    const failedState: ProxyPageState = {
      ...inProgressState,
      testingAll: false,
      testingProxyIds: new Set<string>(),
      errorMessage: sanitizeDisplayText(reason),
    };
    onStateChange?.(failedState);
    return failedState;
  }
}

/**
 * Deletes a proxy via `DELETE /admin/api/proxies/:id` and refreshes the proxy list.
 */
export async function deleteProxyAndRefresh(
  apiClient: AdminApiClient,
  proxyId: string,
): Promise<readonly MaskedProxyItem[]> {
  await apiClient.deleteProxy(proxyId);
  const refreshed = await apiClient.listProxies();
  return refreshed.proxies;
}

function renderDeleteConfirmDialogHtml(confirm: ProxyDeleteConfirmationState | null): string {
  if (confirm === null) {
    return '';
  }
  const safeId = escapeSafeText(confirm.proxyId);
  const safeName = escapeSafeText(confirm.displayName);
  const assignedWarning =
    confirm.assignedAccountCount > 0
      ? ` Hiện có <strong class="tabular-nums">${formatInteger(confirm.assignedAccountCount)}</strong> tài khoản đang gắn proxy này và sẽ tự động chuyển về "Không dùng (trực tiếp)".`
      : '';

  return (
    '<div class="confirm-box banner--error" data-dialog="delete-proxy" role="alertdialog" aria-label="Xác nhận xóa proxy">' +
    '<div class="confirm-box-body">' +
    `<strong>Xác nhận xóa proxy "${safeName}"?</strong>` +
    `<span class="muted-text">Thao tác này sẽ xóa vĩnh viễn proxy khỏi danh sách.${assignedWarning}</span>` +
    '</div>' +
    '<div class="action-group">' +
    `<button type="button" class="btn btn--danger btn--sm" data-action="confirm-delete-proxy" data-proxy-id="${safeId}">Xóa proxy</button>` +
    '<button type="button" class="btn btn--sm" data-action="cancel-delete-proxy">Hủy</button>' +
    '</div>' +
    '</div>'
  );
}

function renderProxyTableRowsHtml(state: ProxyPageState): string {
  return state.proxies
    .map((proxy) => {
      const safeId = escapeSafeText(proxy.id);
      const displayName =
        proxy.displayName !== null && proxy.displayName.trim().length > 0
          ? proxy.displayName.trim()
          : `${proxy.host}:${proxy.port}`;
      const safeDisplayName = escapeSafeText(displayName);
      const endpoint = `${proxy.host}:${proxy.port}`;
      const credentialText = formatProxyCredentialDisplay(proxy);
      const assignedCount = proxy.assignedAccountCount ?? 0;
      const isTesting = state.testingAll || state.testingProxyIds.has(proxy.id);
      const isDeleting = state.deletingProxyIds.has(proxy.id);

      let resultCellHtml: string;
      if (isTesting) {
        resultCellHtml =
          '<span class="badge badge--warn" data-status="proxy-testing">Đang kiểm tra...</span>';
      } else {
        const formatted = formatProxyTestResult(proxy.lastTest);
        resultCellHtml =
          `<div class="proxy-result-cell">` +
          `<span class="badge ${formatted.badgeClass}">${escapeSafeText(formatted.badgeLabel)}</span> ` +
          `<span class="mono tabular-nums proxy-result-text">${escapeSafeText(formatted.summaryText)}</span>` +
          '</div>';
      }

      const testBtnLabel = isTesting ? 'Đang kiểm tra...' : 'Test kết nối';
      const testDisabledAttr = isTesting || isDeleting ? ' disabled' : '';
      const deleteDisabledAttr = isTesting || isDeleting ? ' disabled' : '';

      return (
        `<tr data-proxy-row="${safeId}">` +
        `<td><strong>${safeDisplayName}</strong><div class="table-subtext mono">${safeId}</div></td>` +
        `<td><span class="badge badge--muted">${escapeSafeText(proxy.type)}</span></td>` +
        `<td class="mono tabular-nums">${escapeSafeText(endpoint)}</td>` +
        `<td class="mono">${escapeSafeText(credentialText)}</td>` +
        `<td class="numeric-col tabular-nums">${formatInteger(assignedCount)}</td>` +
        `<td>${resultCellHtml}</td>` +
        '<td>' +
        '<div class="action-group action-group--end">' +
        `<button type="button" class="btn btn--sm" data-action="test-proxy" data-proxy-id="${safeId}"${testDisabledAttr}>${testBtnLabel}</button>` +
        `<button type="button" class="btn btn--danger btn--sm" data-action="request-delete-proxy" data-proxy-id="${safeId}" data-proxy-label="${safeDisplayName}" data-assigned-count="${formatInteger(assignedCount)}"${deleteDisabledAttr}>Xóa</button>` +
        '</div>' +
        '</td>' +
        '</tr>'
      );
    })
    .join('');
}

/**
 * Renders the full Proxy Management (`#/proxies`) screen: single-proxy add form,
 * bulk multi-line paste import, batch `Test tất cả` toolbar, connectivity result table
 * with exact `<exitIp> - <countryCode> (<countryName>) - <latencyMs>ms` formatting,
 * masked credentials, assigned account counts, and delete confirmation.
 */
export function renderProxyPageHtml(state: ProxyPageState): string {
  const errorBanner =
    state.errorMessage !== null
      ? `<div class="banner banner--error" data-banner="proxy-page-error">${escapeSafeText(state.errorMessage)}</div>`
      : '';

  const formsHtml = renderProxyFormsHtml(state.forms);

  const okCount = state.proxies.filter((p) => p.lastTest?.status === 'ok').length;
  const failedCount = state.proxies.filter((p) => p.lastTest?.status === 'failed').length;
  const testAllDisabled =
    state.testingAll || state.backendUnavailable || state.proxies.length === 0;
  const testAllLabel = state.testingAll ? 'Đang test tất cả...' : 'Test tất cả';

  const progressBanner = state.testingAll
    ? `<div class="banner banner--info" data-banner="proxy-test-all-progress">Đang kiểm tra kết nối đồng loạt cho <strong class="tabular-nums">${formatInteger(state.proxies.length)}</strong> proxy...</div>`
    : '';

  const summaryBanner =
    state.testAllSummary !== null
      ? `<div class="banner ${state.testAllSummary.failed > 0 ? 'banner--warn' : 'banner--ok'}" data-banner="proxy-test-all-summary">` +
        `<strong class="tabular-nums">Kết quả Test tất cả: ${formatInteger(state.testAllSummary.ok)} OK · ${formatInteger(state.testAllSummary.failed)} lỗi / ${formatInteger(state.testAllSummary.total)} proxy</strong>` +
        '</div>'
      : '';

  const deleteDialogHtml = renderDeleteConfirmDialogHtml(state.deleteConfirm);

  let tableBodyRegion: string;
  if (state.backendUnavailable) {
    tableBodyRegion =
      '<div class="banner banner--warn" data-state="proxy-backend-unavailable">' +
      'Endpoint quản lý Proxy (/admin/api/proxies) hiện chưa khả dụng trên máy chủ trạm.' +
      '</div>';
  } else if (state.proxies.length === 0) {
    tableBodyRegion =
      '<p class="muted-text" data-state="proxy-list-empty">Chưa có proxy HTTP nào được lưu. Thêm proxy ở biểu mẫu phía trên để bắt đầu kiểm tra kết nối và gắn cho tài khoản.</p>';
  } else {
    tableBodyRegion =
      '<div class="table-wrap">' +
      '<table class="data-table" data-table="proxy-list">' +
      '<thead>' +
      '<tr>' +
      '<th>Tên gợi nhớ</th>' +
      '<th>Loại</th>' +
      '<th>IP/Host:Port</th>' +
      '<th>Xác thực</th>' +
      '<th class="numeric-col">Tài khoản gắn</th>' +
      '<th>Kết quả kiểm tra</th>' +
      '<th class="numeric-col">Thao tác</th>' +
      '</tr>' +
      '</thead>' +
      `<tbody>${renderProxyTableRowsHtml(state)}</tbody>` +
      '</table>' +
      '</div>';
  }

  const listPanelHtml =
    '<section class="panel" id="proxy-list-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Quản lý Proxy — Danh sách Proxy HTTP</h2>' +
    `<p class="panel-subtitle tabular-nums">Tổng: ${formatInteger(state.proxies.length)} proxy · OK: ${formatInteger(okCount)} · Lỗi: ${formatInteger(failedCount)}</p>` +
    '</div>' +
    '<div class="action-group">' +
    `<button type="button" class="btn btn--primary btn--sm" data-action="test-all-proxies"${testAllDisabled ? ' disabled' : ''}>${testAllLabel}</button>` +
    '</div>' +
    '</div>' +
    progressBanner +
    summaryBanner +
    deleteDialogHtml +
    tableBodyRegion +
    '</section>';

  return errorBanner + formsHtml + listPanelHtml;
}

/**
 * Attaches delegated `click` and `submit` event listeners for the Proxy Management page
 * and returns a cleanup function.
 */
export function bindProxyPageEvents(
  container: DelegatedEventRoot,
  handlers: ProxyPageActionHandlers,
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
    if (action === 'switch-proxy-form-mode') {
      const mode = trigger.getAttribute('data-mode');
      if (mode === 'single' || mode === 'bulk') {
        handlers.onSwitchFormMode(mode);
      }
      return;
    }
    if (action === 'test-proxy') {
      const proxyId = trigger.getAttribute('data-proxy-id');
      if (proxyId !== null && proxyId.length > 0) {
        void handlers.onTestSingleProxy(proxyId);
      }
      return;
    }
    if (action === 'test-all-proxies') {
      void handlers.onTestAllProxies();
      return;
    }
    if (action === 'request-delete-proxy') {
      const proxyId = trigger.getAttribute('data-proxy-id');
      const displayName = trigger.getAttribute('data-proxy-label') ?? '';
      const rawCount = Number(trigger.getAttribute('data-assigned-count') ?? '0');
      const assignedAccountCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.trunc(rawCount) : 0;
      if (proxyId !== null && proxyId.length > 0) {
        handlers.onRequestDeleteProxy(proxyId, displayName, assignedAccountCount);
      }
      return;
    }
    if (action === 'confirm-delete-proxy') {
      const proxyId = trigger.getAttribute('data-proxy-id');
      if (proxyId !== null && proxyId.length > 0) {
        void handlers.onConfirmDeleteProxy(proxyId);
      }
      return;
    }
    if (action === 'cancel-delete-proxy') {
      handlers.onCancelDeleteProxy();
    }
  };

  const onSubmit = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    const formName = rawTarget.getAttribute('data-form');
    if (formName === 'add-single-proxy') {
      event.preventDefault();
      void handlers.onSubmitSingleProxy({
        type: 'HTTP',
        host: readFormField(rawTarget, 'input[name="host"]'),
        port: readFormField(rawTarget, 'input[name="port"]'),
        username: readFormField(rawTarget, 'input[name="username"]'),
        password: readFormField(rawTarget, 'input[name="password"]'),
        displayName: readFormField(rawTarget, 'input[name="displayName"]'),
      });
      return;
    }
    if (formName === 'import-proxies-bulk') {
      event.preventDefault();
      void handlers.onSubmitBulkProxies(readFormField(rawTarget, 'textarea[name="bulkText"]'));
    }
  };

  container.addEventListener('click', onClick);
  container.addEventListener('submit', onSubmit);

  return () => {
    container.removeEventListener('click', onClick);
    container.removeEventListener('submit', onSubmit);
  };
}
