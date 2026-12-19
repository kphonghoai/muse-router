import {
  AdminApiClient,
  AdminApiError,
  type MaskedAccountItem,
  type VideoJobItem,
} from '../api-client.ts';
import { formatInteger } from '../dom-utils.ts';
import {
  type JobDisplayContext,
  classifyJobStatus,
  escapeSafeJobText,
  formatJobAccount,
  sanitizeJobText,
} from '../formatters/job-format.ts';
import type { DelegatedEventRoot } from './dashboard-home.ts';
import { renderJobEntriesHtml } from './job-entry.ts';

/** Supported status filter tabs on the `Job Video` screen. */
export type JobFilterKey = 'all' | 'completed' | 'failed' | 'active' | 'cancelled';

/** Descriptor for a status filter button on the `Job Video` screen. */
export interface JobFilterOption {
  readonly key: JobFilterKey;
  readonly label: string;
}

/** Vietnamese status filter options for the persisted video-job list. */
export const JOB_FILTER_OPTIONS: readonly JobFilterOption[] = [
  { key: 'all', label: 'Tất cả' },
  { key: 'completed', label: 'Hoàn thành' },
  { key: 'failed', label: 'Thất bại' },
  { key: 'active', label: 'Đang xử lý' },
  { key: 'cancelled', label: 'Đã hủy' },
];

/** Loaded API payload bundle for the `Job Video` (`#/jobs`) page. */
export interface LoadedJobsPageData {
  readonly jobs: readonly VideoJobItem[];
  readonly total: number;
  readonly accounts: readonly MaskedAccountItem[];
  readonly backendUnavailable: boolean;
  readonly errorMessage: string | null;
}

/** Complete interactive view state for the `Job Video` (`#/jobs`) page. */
export interface JobsPageState {
  readonly jobs: readonly VideoJobItem[];
  readonly total: number;
  readonly accountsById: ReadonlyMap<string, MaskedAccountItem>;
  readonly activeFilter: JobFilterKey;
  readonly searchQuery: string;
  readonly refreshing: boolean;
  readonly backendUnavailable: boolean;
  readonly errorMessage: string | null;
}

/** Interactive action callbacks wired by {@link bindJobsPageEvents}. */
export interface JobsPageActionHandlers {
  readonly onChangeFilter: (filter: JobFilterKey) => void;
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

function isJobFilterKey(value: string | null): value is JobFilterKey {
  return (
    value === 'all' ||
    value === 'completed' ||
    value === 'failed' ||
    value === 'active' ||
    value === 'cancelled'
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
 * Loads persisted video jobs from `GET /admin/api/jobs` alongside optional account metadata
 * used to resolve human-readable labels. Gracefully handles `404`/`501` backend
 * unavailability (older station builds without the jobs endpoint) without throwing.
 */
export async function loadJobsPageData(apiClient: AdminApiClient): Promise<LoadedJobsPageData> {
  const [jobsResult, accountsResult] = await Promise.allSettled([
    apiClient.listJobs(),
    apiClient.listAccounts(),
  ]);

  const accounts =
    accountsResult.status === 'fulfilled' && Array.isArray(accountsResult.value.accounts)
      ? accountsResult.value.accounts
      : [];

  if (jobsResult.status === 'fulfilled') {
    const jobs = Array.isArray(jobsResult.value.jobs) ? jobsResult.value.jobs : [];
    const total =
      typeof jobsResult.value.total === 'number' && Number.isFinite(jobsResult.value.total)
        ? jobsResult.value.total
        : jobs.length;
    return {
      jobs,
      total,
      accounts,
      backendUnavailable: false,
      errorMessage: null,
    };
  }

  const reason: unknown = jobsResult.reason;
  if (reason instanceof AdminApiError && (reason.statusCode === 404 || reason.statusCode === 501)) {
    return {
      jobs: [],
      total: 0,
      accounts,
      backendUnavailable: true,
      errorMessage: null,
    };
  }

  const message = reason instanceof Error ? reason.message : 'Không thể tải danh sách job.';
  return {
    jobs: [],
    total: 0,
    accounts,
    backendUnavailable: false,
    errorMessage: sanitizeJobText(message),
  };
}

/**
 * Constructs initial {@link JobsPageState} from loaded API data.
 */
export function createJobsPageState(loaded: LoadedJobsPageData): JobsPageState {
  return {
    jobs: loaded.jobs,
    total: loaded.total,
    accountsById: indexById(loaded.accounts),
    activeFilter: 'all',
    searchQuery: '',
    refreshing: false,
    backendUnavailable: loaded.backendUnavailable,
    errorMessage: loaded.errorMessage,
  };
}

/**
 * Evaluates whether a single {@link VideoJobItem} matches the selected status filter tab.
 * `active` groups the two non-terminal states (`queued`, `in_progress`).
 */
export function matchesJobFilter(job: VideoJobItem, filter: JobFilterKey): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'completed':
      return job.status === 'completed';
    case 'failed':
      return job.status === 'failed';
    case 'active':
      return job.status === 'queued' || job.status === 'in_progress';
    case 'cancelled':
      return job.status === 'cancelled';
  }
}

function buildSearchHaystack(job: VideoJobItem, context: JobDisplayContext): string {
  const parts: string[] = [
    job.jobId,
    job.upstreamJobId,
    formatJobAccount(job, context),
    job.accountId,
    job.caller ?? '',
    job.route ?? '',
    job.model,
    job.status,
    classifyJobStatus(job).badgeLabel,
    job.error !== null ? job.error.code : '',
    job.error !== null ? sanitizeJobText(job.error.message) : '',
    job.output?.fileRef ?? '',
    job.output?.videoUrl ?? '',
  ];
  return parts.join(' ').toLowerCase();
}

/**
 * Filters persisted video jobs by status tab and case-insensitive search query matched
 * strictly against sanitized (secret-redacted) job, account, and error text.
 */
export function filterJobs(
  jobs: readonly VideoJobItem[],
  filter: JobFilterKey,
  searchQuery: string,
  context: JobDisplayContext = {},
): VideoJobItem[] {
  const normalizedQuery = searchQuery.trim().toLowerCase();
  return jobs.filter((job) => {
    if (!matchesJobFilter(job, filter)) {
      return false;
    }
    if (normalizedQuery.length === 0) {
      return true;
    }
    return buildSearchHaystack(job, context).includes(normalizedQuery);
  });
}

/**
 * Refreshes `Job Video` data from the station API with visible loading state while
 * preserving the operator's active status filter and search query.
 */
export async function refreshJobsPage(
  apiClient: AdminApiClient,
  state: JobsPageState,
  onStateChange?: (nextState: JobsPageState) => void,
): Promise<JobsPageState> {
  const loadingState: JobsPageState = {
    ...state,
    refreshing: true,
    errorMessage: null,
  };
  onStateChange?.(loadingState);

  const loaded = await loadJobsPageData(apiClient);
  const refreshedState: JobsPageState = {
    jobs: loaded.jobs,
    total: loaded.total,
    accountsById: indexById(loaded.accounts),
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
 * Renders the full `Job Video` (`#/jobs`) screen with status filter tabs, job/account/error
 * search input, manual Refresh action, full persisted job cards (including the true stored
 * error for failures), and graceful empty/unavailable/error states.
 */
export function renderJobsPageHtml(state: JobsPageState): string {
  const context: JobDisplayContext = {
    accountsById: state.accountsById,
  };

  const countsByFilter: Readonly<Record<JobFilterKey, number>> = {
    all: state.jobs.length,
    completed: state.jobs.filter((job) => matchesJobFilter(job, 'completed')).length,
    failed: state.jobs.filter((job) => matchesJobFilter(job, 'failed')).length,
    active: state.jobs.filter((job) => matchesJobFilter(job, 'active')).length,
    cancelled: state.jobs.filter((job) => matchesJobFilter(job, 'cancelled')).length,
  };

  const filteredJobs = filterJobs(state.jobs, state.activeFilter, state.searchQuery, context);

  const filterButtonsHtml = JOB_FILTER_OPTIONS.map((option) => {
    const activeClass = state.activeFilter === option.key ? ' is-active' : '';
    const count = countsByFilter[option.key];
    return (
      `<button type="button" class="tab-btn${activeClass}" data-action="filter-jobs" data-filter="${option.key}" aria-pressed="${state.activeFilter === option.key ? 'true' : 'false'}">` +
      `${escapeSafeJobText(option.label)} <span class="mono tabular-nums">(${formatInteger(count)})</span>` +
      '</button>'
    );
  }).join('');

  const hasActiveFilter = state.activeFilter !== 'all' || state.searchQuery.trim().length > 0;
  const clearBtnHtml = hasActiveFilter
    ? '<button type="button" class="btn btn--sm" data-action="clear-job-filters">Xóa bộ lọc</button>'
    : '';

  const errorBanner =
    state.errorMessage !== null
      ? `<div class="banner banner--error" data-banner="jobs-error">${escapeSafeJobText(state.errorMessage)}</div>`
      : '';

  const refreshLabel = state.refreshing ? 'Đang làm mới...' : 'Làm mới';
  const refreshDisabledAttr = state.refreshing ? ' disabled' : '';

  let bodyHtml: string;
  if (state.backendUnavailable) {
    bodyHtml =
      '<div class="banner banner--warn" data-state="jobs-backend-unavailable">' +
      'Endpoint danh sách Job (/admin/api/jobs) hiện chưa khả dụng trên máy chủ trạm.' +
      '</div>';
  } else if (state.jobs.length === 0) {
    bodyHtml =
      '<p class="muted-text" data-state="jobs-empty">' +
      'Chưa có job tạo video nào được ghi lại. Các job gửi qua API /v1/videos sẽ xuất hiện tại đây cùng trạng thái và lý do lỗi thật.' +
      '</p>';
  } else if (filteredJobs.length === 0) {
    bodyHtml =
      '<div class="banner banner--info" data-state="jobs-no-matches">' +
      '<span>Không tìm thấy job nào khớp bộ lọc hiện tại.</span>' +
      '<button type="button" class="btn btn--sm" data-action="clear-job-filters">Hiển thị tất cả</button>' +
      '</div>';
  } else {
    bodyHtml = renderJobEntriesHtml(filteredJobs, context);
  }

  return (
    errorBanner +
    '<section class="panel" id="jobs-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Danh sách Job Video</h2>' +
    `<p class="panel-subtitle tabular-nums">Hiển thị ${formatInteger(filteredJobs.length)} / ${formatInteger(state.total)} job · Hoàn thành: ${formatInteger(countsByFilter.completed)} · Thất bại: ${formatInteger(countsByFilter.failed)} · Đang xử lý: ${formatInteger(countsByFilter.active)}</p>` +
    '</div>' +
    '<div class="action-group">' +
    `<button type="button" class="btn btn--sm" data-action="refresh-jobs"${refreshDisabledAttr}>${refreshLabel}</button>` +
    '</div>' +
    '</div>' +
    '<div class="job-toolbar">' +
    `<div class="tab-group" role="tablist" aria-label="Bộ lọc trạng thái Job">${filterButtonsHtml}</div>` +
    '<form class="inline-form job-search-form" data-form="job-search">' +
    `<input type="search" class="input" name="searchQuery" data-input="job-search" value="${escapeSafeJobText(state.searchQuery)}" placeholder="Tìm theo job, tài khoản, mã lỗi..." aria-label="Tìm kiếm Job" />` +
    '<button type="submit" class="btn btn--sm">Tìm</button>' +
    clearBtnHtml +
    '</form>' +
    '</div>' +
    bodyHtml +
    '</section>'
  );
}

/**
 * Attaches delegated `click`, `input`, and `submit` listeners for the `Job Video` page
 * and returns a cleanup function.
 */
export function bindJobsPageEvents(
  container: DelegatedEventRoot,
  handlers: JobsPageActionHandlers,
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
    if (action === 'filter-jobs') {
      const filter = trigger.getAttribute('data-filter');
      if (isJobFilterKey(filter)) {
        handlers.onChangeFilter(filter);
      }
      return;
    }
    if (action === 'clear-job-filters') {
      handlers.onClearFilters();
      return;
    }
    if (action === 'refresh-jobs') {
      void handlers.onRefresh();
    }
  };

  const onInput = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    if (rawTarget.getAttribute('data-input') === 'job-search') {
      handlers.onChangeSearch(typeof rawTarget.value === 'string' ? rawTarget.value : '');
    }
  };

  const onSubmit = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    if (rawTarget.getAttribute('data-form') === 'job-search') {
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
