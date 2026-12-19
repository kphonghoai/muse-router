import {
  AdminApiClient,
  AdminApiError,
  type MaskedAccountItem,
  type MaskedProxyItem,
  type TestLogItem,
} from '../api-client.ts';
import { formatInteger } from '../dom-utils.ts';
import {
  type TestLogDisplayContext,
  escapeSafeTestLogText,
  formatTestDuration,
  formatTestLogAccount,
  formatTestLogRoute,
  formatTestTypeLabel,
  sanitizeTestLogText,
} from '../formatters/test-log-format.ts';
import type { DelegatedEventRoot } from './dashboard-home.ts';
import { renderTestLogEntriesHtml } from './test-log-entry.ts';

/** Supported classification filter tabs on the `Nhật ký Test` screen. */
export type TestLogFilterKey = 'all' | 'ok' | 'region_blocked' | 'cookie' | 'error';

/** Descriptor for a classification filter button on the `Nhật ký Test` screen. */
export interface TestLogFilterOption {
  readonly key: TestLogFilterKey;
  readonly label: string;
}

/** Exact Vietnamese classification filter options matching `spec.md` FR-4. */
export const TEST_LOG_FILTER_OPTIONS: readonly TestLogFilterOption[] = [
  { key: 'all', label: 'Tất cả' },
  { key: 'ok', label: 'OK' },
  { key: 'region_blocked', label: 'Region-blocked' },
  { key: 'cookie', label: 'Cookie test' },
  { key: 'error', label: 'Lỗi' },
];

/** Loaded API payload bundle for the `Nhật ký Test` (`#/test-log`) page. */
export interface LoadedTestLogPageData {
  readonly entries: readonly TestLogItem[];
  readonly total: number;
  readonly accounts: readonly MaskedAccountItem[];
  readonly proxies: readonly MaskedProxyItem[];
  readonly backendUnavailable: boolean;
  readonly errorMessage: string | null;
}

/** Complete interactive view state for the `Nhật ký Test` (`#/test-log`) page. */
export interface TestLogPageState {
  readonly entries: readonly TestLogItem[];
  readonly total: number;
  readonly accountsById: ReadonlyMap<string, MaskedAccountItem>;
  readonly proxiesById: ReadonlyMap<string, MaskedProxyItem>;
  readonly activeFilter: TestLogFilterKey;
  readonly searchQuery: string;
  readonly refreshing: boolean;
  readonly backendUnavailable: boolean;
  readonly errorMessage: string | null;
}

/** Interactive action callbacks wired by {@link bindTestLogPageEvents}. */
export interface TestLogPageActionHandlers {
  readonly onChangeFilter: (filter: TestLogFilterKey) => void;
  readonly onChangeSearch: (query: string) => void;
  readonly onClearFilters: () => void;
  readonly onRefresh: () => Promise<void> | void;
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

function isTestLogFilterKey(value: string | null): value is TestLogFilterKey {
  return (
    value === 'all' ||
    value === 'ok' ||
    value === 'region_blocked' ||
    value === 'cookie' ||
    value === 'error'
  );
}

function readFormField(form: DelegatedControlLike, selector: string, fallback = ''): string {
  if (typeof form.querySelector !== 'function') {
    return fallback;
  }
  const node = form.querySelector(selector);
  return typeof node?.value === 'string' ? node.value : fallback;
}

function indexById<T extends { readonly id: string }>(items: readonly T[]): ReadonlyMap<string, T> {
  return new Map<string, T>(items.map((item) => [item.id, item]));
}

/**
 * Loads diagnostic test logs from `GET /admin/api/test-logs` alongside optional account/proxy
 * metadata used to resolve human-readable labels and country codes. Gracefully handles
 * `404`/`501` backend unavailability without throwing.
 */
export async function loadTestLogPageData(
  apiClient: AdminApiClient,
): Promise<LoadedTestLogPageData> {
  const [logsResult, accountsResult, proxiesResult] = await Promise.allSettled([
    apiClient.listTestLogs(),
    apiClient.listAccounts(),
    apiClient.listProxies(),
  ]);

  const accounts =
    accountsResult.status === 'fulfilled' && Array.isArray(accountsResult.value.accounts)
      ? accountsResult.value.accounts
      : [];
  const proxies =
    proxiesResult.status === 'fulfilled' && Array.isArray(proxiesResult.value.proxies)
      ? proxiesResult.value.proxies
      : [];

  if (logsResult.status === 'fulfilled') {
    const entries = Array.isArray(logsResult.value.entries) ? logsResult.value.entries : [];
    const total =
      typeof logsResult.value.total === 'number' && Number.isFinite(logsResult.value.total)
        ? logsResult.value.total
        : entries.length;
    return {
      entries,
      total,
      accounts,
      proxies,
      backendUnavailable: false,
      errorMessage: null,
    };
  }

  const reason: unknown = logsResult.reason;
  if (reason instanceof AdminApiError && (reason.statusCode === 404 || reason.statusCode === 501)) {
    return {
      entries: [],
      total: 0,
      accounts,
      proxies,
      backendUnavailable: true,
      errorMessage: null,
    };
  }

  const message = reason instanceof Error ? reason.message : 'Không thể tải nhật ký test.';
  return {
    entries: [],
    total: 0,
    accounts,
    proxies,
    backendUnavailable: false,
    errorMessage: sanitizeTestLogText(message),
  };
}

/**
 * Constructs initial {@link TestLogPageState} from loaded API data.
 */
export function createTestLogPageState(loaded: LoadedTestLogPageData): TestLogPageState {
  return {
    entries: loaded.entries,
    total: loaded.total,
    accountsById: indexById(loaded.accounts),
    proxiesById: indexById(loaded.proxies),
    activeFilter: 'all',
    searchQuery: '',
    refreshing: false,
    backendUnavailable: loaded.backendUnavailable,
    errorMessage: loaded.errorMessage,
  };
}

/**
 * Evaluates whether a single {@link TestLogItem} matches the selected classification filter tab.
 */
export function matchesTestLogFilter(entry: TestLogItem, filter: TestLogFilterKey): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'ok':
      return entry.classification === 'ok';
    case 'region_blocked':
      return entry.classification === 'region_blocked';
    case 'cookie':
      return entry.testType === 'cookie';
    case 'error':
      return (
        entry.classification === 'failed' ||
        entry.classification === 'session_expired' ||
        entry.classification === 'error'
      );
  }
}

function buildSearchHaystack(entry: TestLogItem, context: TestLogDisplayContext): string {
  const proxy = entry.proxyId !== null ? context.proxiesById?.get(entry.proxyId) : undefined;
  const parts: string[] = [
    entry.id,
    formatTestTypeLabel(entry.testType),
    entry.testType,
    formatTestLogAccount(entry, context),
    formatTestLogRoute(entry, context),
    entry.route,
    formatTestDuration(entry.durationMs),
    sanitizeTestLogText(entry.message),
    entry.guidance !== null ? sanitizeTestLogText(entry.guidance) : '',
    proxy?.lastTest?.countryCode ?? '',
    proxy?.lastTest?.countryName ?? '',
  ];
  return parts.join(' ').toLowerCase();
}

/**
 * Filters diagnostic test-log entries by classification tab and case-insensitive search query
 * matched strictly against sanitized (secret-redacted) account, route, proxy, and log text.
 */
export function filterTestLogEntries(
  entries: readonly TestLogItem[],
  filter: TestLogFilterKey,
  searchQuery: string,
  context: TestLogDisplayContext = {},
): TestLogItem[] {
  const normalizedQuery = searchQuery.trim().toLowerCase();
  return entries.filter((entry) => {
    if (!matchesTestLogFilter(entry, filter)) {
      return false;
    }
    if (normalizedQuery.length === 0) {
      return true;
    }
    return buildSearchHaystack(entry, context).includes(normalizedQuery);
  });
}

/**
 * Refreshes `Nhật ký Test` data from the station API with visible loading state while preserving
 * the operator's active classification filter and search query.
 */
export async function refreshTestLogPage(
  apiClient: AdminApiClient,
  state: TestLogPageState,
  onStateChange?: (nextState: TestLogPageState) => void,
): Promise<TestLogPageState> {
  const loadingState: TestLogPageState = {
    ...state,
    refreshing: true,
    errorMessage: null,
  };
  onStateChange?.(loadingState);

  const loaded = await loadTestLogPageData(apiClient);
  const refreshedState: TestLogPageState = {
    entries: loaded.entries,
    total: loaded.total,
    accountsById: indexById(loaded.accounts),
    proxiesById: indexById(loaded.proxies),
    activeFilter: state.activeFilter,
    searchQuery: state.searchQuery,
    refreshing: false,
    backendUnavailable: loaded.backendUnavailable,
    errorMessage: loaded.errorMessage,
  };
  onStateChange?.(refreshedState);
  return refreshedState;
}

/**
 * Renders the full `Nhật ký Test` (`#/test-log`) screen with classification filter tabs,
 * account/route search input, manual Refresh action, classified test-log entries, and
 * graceful empty/unavailable/error states.
 */
export function renderTestLogPageHtml(state: TestLogPageState): string {
  const context: TestLogDisplayContext = {
    accountsById: state.accountsById,
    proxiesById: state.proxiesById,
  };

  const countsByFilter: Readonly<Record<TestLogFilterKey, number>> = {
    all: state.entries.length,
    ok: state.entries.filter((entry) => matchesTestLogFilter(entry, 'ok')).length,
    region_blocked: state.entries.filter((entry) => matchesTestLogFilter(entry, 'region_blocked'))
      .length,
    cookie: state.entries.filter((entry) => matchesTestLogFilter(entry, 'cookie')).length,
    error: state.entries.filter((entry) => matchesTestLogFilter(entry, 'error')).length,
  };

  const filteredEntries = filterTestLogEntries(
    state.entries,
    state.activeFilter,
    state.searchQuery,
    context,
  );

  const filterButtonsHtml = TEST_LOG_FILTER_OPTIONS.map((option) => {
    const activeClass = state.activeFilter === option.key ? ' is-active' : '';
    const count = countsByFilter[option.key];
    return (
      `<button type="button" class="tab-btn${activeClass}" data-action="filter-test-logs" data-filter="${option.key}" aria-pressed="${state.activeFilter === option.key ? 'true' : 'false'}">` +
      `${escapeSafeTestLogText(option.label)} <span class="mono tabular-nums">(${formatInteger(count)})</span>` +
      '</button>'
    );
  }).join('');

  const hasActiveFilter =
    state.activeFilter !== 'all' || state.searchQuery.trim().length > 0;
  const clearBtnHtml = hasActiveFilter
    ? '<button type="button" class="btn btn--sm" data-action="clear-test-log-filters">Xóa bộ lọc</button>'
    : '';

  const errorBanner =
    state.errorMessage !== null
      ? `<div class="banner banner--error" data-banner="test-log-error">${escapeSafeTestLogText(state.errorMessage)}</div>`
      : '';

  const refreshLabel = state.refreshing ? 'Đang làm mới...' : 'Làm mới';
  const refreshDisabledAttr = state.refreshing ? ' disabled' : '';

  let bodyHtml: string;
  if (state.backendUnavailable) {
    bodyHtml =
      '<div class="banner banner--warn" data-state="test-log-backend-unavailable">' +
      'Endpoint Nhật ký Test (/admin/api/test-logs) hiện chưa khả dụng trên máy chủ trạm.' +
      '</div>';
  } else if (state.entries.length === 0) {
    bodyHtml =
      '<p class="muted-text" data-state="test-log-empty">' +
      'Chưa có bản ghi kiểm tra nào. Chạy Test cookie / Test video từ Account Pool hoặc Test kết nối từ Quản lý Proxy để xem kết quả phân loại tại đây.' +
      '</p>';
  } else if (filteredEntries.length === 0) {
    bodyHtml =
      '<div class="banner banner--info" data-state="test-log-no-matches">' +
      '<span>Không tìm thấy bản ghi nhật ký nào khớp bộ lọc hiện tại.</span>' +
      '<button type="button" class="btn btn--sm" data-action="clear-test-log-filters">Hiển thị tất cả</button>' +
      '</div>';
  } else {
    bodyHtml = renderTestLogEntriesHtml(filteredEntries, context);
  }

  return (
    errorBanner +
    '<section class="panel" id="test-log-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Nhật ký Test</h2>' +
    `<p class="panel-subtitle tabular-nums">Hiển thị ${formatInteger(filteredEntries.length)} / ${formatInteger(state.total)} bản ghi · OK: ${formatInteger(countsByFilter.ok)} · Region-blocked: ${formatInteger(countsByFilter.region_blocked)} · Lỗi: ${formatInteger(countsByFilter.error)}</p>` +
    '</div>' +
    '<div class="action-group">' +
    `<button type="button" class="btn btn--sm" data-action="refresh-test-logs"${refreshDisabledAttr}>${refreshLabel}</button>` +
    '</div>' +
    '</div>' +
    '<div class="test-log-toolbar">' +
    `<div class="tab-group" role="tablist" aria-label="Bộ lọc phân loại Nhật ký Test">${filterButtonsHtml}</div>` +
    '<form class="inline-form test-log-search-form" data-form="test-log-search">' +
    `<input type="search" class="input" name="searchQuery" data-input="test-log-search" value="${escapeSafeTestLogText(state.searchQuery)}" placeholder="Tìm theo tài khoản, tuyến (trực tiếp / US / HTTP proxy)..." aria-label="Tìm kiếm Nhật ký Test" />` +
    '<button type="submit" class="btn btn--sm">Tìm</button>' +
    clearBtnHtml +
    '</form>' +
    '</div>' +
    bodyHtml +
    '</section>'
  );
}

/**
 * Attaches delegated `click`, `input`, and `submit` listeners for the `Nhật ký Test` page
 * and returns a cleanup function.
 */
export function bindTestLogPageEvents(
  container: DelegatedEventRoot,
  handlers: TestLogPageActionHandlers,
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
    if (action === 'filter-test-logs') {
      const filter = trigger.getAttribute('data-filter');
      if (isTestLogFilterKey(filter)) {
        handlers.onChangeFilter(filter);
      }
      return;
    }
    if (action === 'clear-test-log-filters') {
      handlers.onClearFilters();
      return;
    }
    if (action === 'refresh-test-logs') {
      void handlers.onRefresh();
    }
  };

  const onInput = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    if (rawTarget.getAttribute('data-input') === 'test-log-search') {
      handlers.onChangeSearch(typeof rawTarget.value === 'string' ? rawTarget.value : '');
    }
  };

  const onSubmit = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    if (rawTarget.getAttribute('data-form') === 'test-log-search') {
      event.preventDefault();
      handlers.onChangeSearch(readFormField(rawTarget, 'input[name="searchQuery"]'));
    }
  };

  container.addEventListener('click', onClick);
  container.addEventListener('input', onInput);
  container.addEventListener('submit', onSubmit);

  return () => {
    container.removeEventListener('click', onClick);
    container.removeEventListener('input', onInput);
    container.removeEventListener('submit', onSubmit);
  };
}
