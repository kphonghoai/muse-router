import {
  AdminApiClient,
  AdminApiError,
  type ReloginJobItem,
  type VaultEntryItem,
} from '../api-client.ts';
import { escapeSafeText, formatInteger, sanitizeDisplayText } from '../dom-utils.ts';
import type { DelegatedEventRoot } from './dashboard-home.ts';

/** Values collected from the vault add/edit form. The password is write-only: it is submitted but never rendered back into the page. */
export interface VaultEntryFormValues {
  readonly label: string;
  readonly email: string;
  readonly password: string;
  readonly note: string;
}

/** Blank form values used when adding a new vault entry (and after a successful save). */
export const EMPTY_VAULT_FORM_VALUES: VaultEntryFormValues = {
  label: '',
  email: '',
  password: '',
  note: '',
};

/** Loaded API payload bundle for the `Kho tài khoản` (`#/vault`) page. */
export interface LoadedVaultPageData {
  readonly entries: readonly VaultEntryItem[];
  readonly total: number;
  readonly reloginJobByAccountId?: Readonly<Record<string, ReloginJobItem>>;
  readonly backendUnavailable: boolean;
  readonly errorMessage: string | null;
}

/** Complete interactive view state for the `Kho tài khoản` (`#/vault`) page. */
export interface VaultPageState {
  readonly entries: readonly VaultEntryItem[];
  readonly total: number;
  readonly reloginJobByAccountId?: Readonly<Record<string, ReloginJobItem>>;
  readonly editingId: string | null;
  readonly formValues: VaultEntryFormValues;
  readonly formErrorMessage: string | null;
  readonly refreshing: boolean;
  readonly backendUnavailable: boolean;
  readonly errorMessage: string | null;
}

/** Interactive action callbacks wired by {@link bindVaultPageEvents}. */
export interface VaultPageActionHandlers {
  readonly onSubmitEntry: (values: VaultEntryFormValues) => Promise<void> | void;
  readonly onEditEntry: (id: string) => void;
  readonly onCancelEdit: () => void;
  readonly onDeleteEntry: (id: string) => Promise<void> | void;
  readonly onRefresh: () => Promise<void> | void;
  readonly onReloginAccount?: (accountId: string) => Promise<void> | void;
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

function readFormField(form: DelegatedControlLike, selector: string, fallback = ''): string {
  if (typeof form.querySelector !== 'function') {
    return fallback;
  }
  const node = form.querySelector(selector);
  return typeof node?.value === 'string' ? node.value : fallback;
}

/**
 * Loads masked vault entries from `GET /admin/api/vault`. Gracefully handles
 * `404`/`501` backend unavailability (older station builds without the vault
 * endpoint) without throwing.
 */
export async function loadVaultPageData(
  apiClient: AdminApiClient,
): Promise<LoadedVaultPageData> {
  try {
    const [response, reloginRes] = await Promise.all([
      apiClient.listVaultEntries(),
      apiClient.getGlobalReloginStatus().catch(() => null),
    ]);
    const entries = Array.isArray(response.entries) ? response.entries : [];
    const total =
      typeof response.total === 'number' && Number.isFinite(response.total)
        ? response.total
        : entries.length;
    const reloginJobByAccountId: Record<string, ReloginJobItem> = {};
    if (reloginRes !== null && Array.isArray(reloginRes.jobs)) {
      for (const job of reloginRes.jobs) {
        if (reloginJobByAccountId[job.accountId] === undefined) {
          reloginJobByAccountId[job.accountId] = job;
        }
      }
    }
    return {
      entries,
      total,
      reloginJobByAccountId,
      backendUnavailable: false,
      errorMessage: null,
    };
  } catch (error: unknown) {
    if (error instanceof AdminApiError && (error.statusCode === 404 || error.statusCode === 501)) {
      return {
        entries: [],
        total: 0,
        backendUnavailable: true,
        errorMessage: null,
      };
    }
    const message = error instanceof Error ? error.message : 'Không thể tải kho tài khoản.';
    return {
      entries: [],
      total: 0,
      backendUnavailable: false,
      errorMessage: sanitizeDisplayText(message),
    };
  }
}

/**
 * Constructs initial {@link VaultPageState} from loaded API data with a blank add form.
 */
export function createVaultPageState(loaded: LoadedVaultPageData): VaultPageState {
  return {
    entries: loaded.entries,
    total: loaded.total,
    reloginJobByAccountId: loaded.reloginJobByAccountId ?? {},
    editingId: null,
    formValues: EMPTY_VAULT_FORM_VALUES,
    formErrorMessage: null,
    refreshing: false,
    backendUnavailable: loaded.backendUnavailable,
    errorMessage: loaded.errorMessage,
  };
}

/**
 * Returns the state for editing an existing entry: the form is prefilled with the
 * entry's label/email/note while the password field stays blank (write-only —
 * submitting a blank password keeps the stored one). Unknown ids leave the state unchanged.
 */
export function startEditVaultEntry(state: VaultPageState, id: string): VaultPageState {
  const entry = state.entries.find((candidate) => candidate.id === id);
  if (entry === undefined) {
    return state;
  }
  return {
    ...state,
    editingId: entry.id,
    formValues: {
      label: entry.label,
      email: entry.email,
      password: '',
      note: entry.note,
    },
    formErrorMessage: null,
  };
}

/**
 * Returns the state with the edit form reset back to blank "add" mode.
 */
export function cancelEditVaultEntry(state: VaultPageState): VaultPageState {
  return {
    ...state,
    editingId: null,
    formValues: EMPTY_VAULT_FORM_VALUES,
    formErrorMessage: null,
  };
}

/**
 * Refreshes vault entries from the station API with visible loading state while
 * preserving the operator's current edit context (editing entry and typed values).
 */
export async function refreshVaultPage(
  apiClient: AdminApiClient,
  state: VaultPageState,
  onStateChange?: (nextState: VaultPageState) => void,
): Promise<VaultPageState> {
  const loadingState: VaultPageState = {
    ...state,
    refreshing: true,
    errorMessage: null,
  };
  onStateChange?.(loadingState);

  const loaded = await loadVaultPageData(apiClient);
  const refreshedState: VaultPageState = {
    entries: loaded.entries,
    total: loaded.total,
    reloginJobByAccountId: loaded.reloginJobByAccountId ?? {},
    editingId: state.editingId,
    formValues: state.formValues,
    formErrorMessage: state.formErrorMessage,
    refreshing: false,
    backendUnavailable: loaded.backendUnavailable,
    errorMessage: loaded.errorMessage,
  };
  onStateChange?.(refreshedState);
  return refreshedState;
}

function renderVaultReloginStatus(job: ReloginJobItem | undefined): string {
  if (job === undefined) {
    return '';
  }
  const badgeClass =
    job.status === 'done'
      ? 'badge--ok'
      : job.status === 'failed'
        ? 'badge--error'
        : job.status === 'running' || job.status === 'waiting_code' || job.status === 'manual'
          ? 'badge--warn'
          : 'badge--muted';
  const reasonText =
    job.reason !== null && job.reason.trim().length > 0
      ? ` — ${escapeSafeText(job.reason)}`
      : '';
  return `<div class="table-subtext"><span class="badge ${badgeClass}" data-vault-relogin-status="${escapeSafeText(job.status)}">Relogin: ${escapeSafeText(job.status)}</span>${reasonText}</div>`;
}

function renderVaultEntryRow(
  entry: VaultEntryItem,
  reloginJob: ReloginJobItem | undefined,
): string {
  const safeId = escapeSafeText(entry.id);
  const passwordBadge = entry.hasPassword
    ? '<span class="badge badge--ok">Đã lưu</span>'
    : '<span class="badge badge--muted">Chưa có</span>';
  const linkedText =
    entry.linkedAccount !== null ? escapeSafeText(entry.linkedAccount.label) : '—';
  const noteText = entry.note.trim().length > 0 ? escapeSafeText(entry.note) : '—';

  const reloginBadge =
    entry.needsRelogin === true
      ? ' <span class="badge badge--error" data-needs-relogin="true">Cần đăng nhập lại</span>'
      : '';
  const reloginActionBtn =
    entry.linkedAccount !== null
      ? `<button type="button" class="btn btn--sm" data-action="relogin-vault-account" data-account-id="${escapeSafeText(entry.linkedAccount.id)}"${
          reloginJob?.status === 'queued' || reloginJob?.status === 'running' ? ' disabled' : ''
        }>Đăng nhập lại</button>`
      : '';

  return (
    `<tr data-vault-row="${safeId}">` +
    '<td>' +
    `<div>${escapeSafeText(entry.label)}</div>` +
    `<div class="table-subtext mono">${safeId}</div>` +
    '</td>' +
    `<td class="mono">${escapeSafeText(entry.email)}</td>` +
    `<td>${passwordBadge}</td>` +
    `<td>${linkedText}${reloginBadge}${renderVaultReloginStatus(reloginJob)}</td>` +
    `<td>${noteText}</td>` +
    '<td>' +
    '<div class="action-group">' +
    reloginActionBtn +
    `<button type="button" class="btn btn--sm" data-action="edit-vault-entry" data-id="${safeId}">Sửa</button>` +
    `<button type="button" class="btn btn--sm btn--danger" data-action="delete-vault-entry" data-id="${safeId}">Xóa</button>` +
    '</div>' +
    '</td>' +
    '</tr>'
  );
}

function renderVaultFormHtml(state: VaultPageState): string {
  const isEditing = state.editingId !== null;
  const formTitle = isEditing ? 'Sửa tài khoản' : 'Thêm tài khoản';
  const submitLabel = isEditing ? 'Lưu thay đổi' : 'Thêm tài khoản';
  const passwordPlaceholder = isEditing
    ? 'Để trống nếu giữ nguyên'
    : 'Nhập mật khẩu (có thể để trống)';
  const cancelButton = isEditing
    ? '<button type="button" class="btn btn--sm" data-action="cancel-vault-edit">Hủy sửa</button>'
    : '';
  const formErrorBanner =
    state.formErrorMessage !== null
      ? `<div class="banner banner--error" data-banner="vault-form-error">${escapeSafeText(state.formErrorMessage)}</div>`
      : '';

  return (
    formErrorBanner +
    '<form class="form-stack" data-form="vault-entry" novalidate>' +
    `<h3 class="panel-subtitle">${formTitle}</h3>` +
    '<div class="form-grid-2">' +
    '<label class="form-field">' +
    '<span class="form-label">Nhãn <span class="required-mark">*</span></span>' +
    `<input type="text" name="label" class="input" autocomplete="off" required value="${escapeSafeText(state.formValues.label)}" placeholder="VD: MUSE01" />` +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Tên đăng nhập (email) <span class="required-mark">*</span></span>' +
    `<input type="text" name="email" class="input mono" autocomplete="off" required value="${escapeSafeText(state.formValues.email)}" placeholder="VD: name@gmail.com" />` +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Mật khẩu</span>' +
    `<input type="password" name="password" class="input mono" autocomplete="new-password" value="" placeholder="${passwordPlaceholder}" />` +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Ghi chú</span>' +
    `<input type="text" name="note" class="input" autocomplete="off" value="${escapeSafeText(state.formValues.note)}" placeholder="Tuỳ chọn" />` +
    '</label>' +
    '</div>' +
    '<div class="action-group">' +
    `<button type="submit" class="btn btn--primary btn--sm">${submitLabel}</button>` +
    cancelButton +
    '</div>' +
    '</form>'
  );
}

/**
 * Renders the full `Kho tài khoản` (`#/vault`) screen: entry counts, the add/edit
 * form (password input always blank), the masked entries table with linked station
 * account labels, and graceful empty/unavailable/error states. Password values are
 * never part of the rendered HTML — only the `Đã lưu` / `Chưa có` presence badge.
 */
export function renderVaultPageHtml(state: VaultPageState): string {
  const withPasswordCount = state.entries.filter((entry) => entry.hasPassword).length;
  const needsReloginCount = state.entries.filter(
    (entry) => entry.needsRelogin === true,
  ).length;

  const errorBanner =
    state.errorMessage !== null
      ? `<div class="banner banner--error" data-banner="vault-error">${escapeSafeText(state.errorMessage)}</div>`
      : '';

  const refreshLabel = state.refreshing ? 'Đang làm mới...' : 'Làm mới';
  const refreshDisabledAttr = state.refreshing ? ' disabled' : '';

  let bodyHtml: string;
  if (state.backendUnavailable) {
    bodyHtml =
      '<div class="banner banner--warn" data-state="vault-backend-unavailable">' +
      'Endpoint kho tài khoản (/admin/api/vault) hiện chưa khả dụng trên máy chủ trạm.' +
      '</div>';
  } else {
    const tableHtml =
      state.entries.length === 0
        ? '<p class="muted-text" data-state="vault-empty">' +
          'Chưa có tài khoản nào trong kho. Dùng biểu mẫu phía trên để thêm tài khoản đầu tiên.' +
          '</p>'
        : '<div class="table-wrap">' +
          '<table class="data-table" aria-label="Danh sách tài khoản trong kho">' +
          '<thead><tr>' +
          '<th>Nhãn</th>' +
          '<th>Tên đăng nhập</th>' +
          '<th>Mật khẩu</th>' +
          '<th>Tài khoản trạm</th>' +
          '<th>Ghi chú</th>' +
          '<th>Thao tác</th>' +
          '</tr></thead>' +
          '<tbody>' +
          state.entries
            .map((entry) =>
              renderVaultEntryRow(
                entry,
                entry.linkedAccount !== null
                  ? state.reloginJobByAccountId?.[entry.linkedAccount.id]
                  : undefined,
              ),
            )
            .join('') +
          '</tbody>' +
          '</table>' +
          '</div>';
    bodyHtml = renderVaultFormHtml(state) + tableHtml;
  }

  return (
    errorBanner +
    '<section class="panel" id="vault-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Kho tài khoản</h2>' +
    `<p class="panel-subtitle tabular-nums">Tổng số ${formatInteger(state.total)} tài khoản · Đã lưu mật khẩu: ${formatInteger(withPasswordCount)} · Chưa có: ${formatInteger(state.entries.length - withPasswordCount)} · Cần đăng nhập lại: ${formatInteger(needsReloginCount)}</p>` +
    '</div>' +
    '<div class="action-group">' +
    `<button type="button" class="btn btn--sm" data-action="refresh-vault"${refreshDisabledAttr}>${refreshLabel}</button>` +
    '</div>' +
    '</div>' +
    bodyHtml +
    '</section>'
  );
}

/**
 * Attaches delegated `click` and `submit` listeners for the `Kho tài khoản` page
 * and returns a cleanup function.
 */
export function bindVaultPageEvents(
  container: DelegatedEventRoot,
  handlers: VaultPageActionHandlers,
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
    if (action === 'refresh-vault') {
      void handlers.onRefresh();
      return;
    }
    if (action === 'cancel-vault-edit') {
      handlers.onCancelEdit();
      return;
    }
    if (action === 'edit-vault-entry' || action === 'delete-vault-entry') {
      const id = trigger.getAttribute('data-id');
      if (id === null || id.trim().length === 0) {
        return;
      }
      if (action === 'edit-vault-entry') {
        handlers.onEditEntry(id);
      } else {
        void handlers.onDeleteEntry(id);
      }
      return;
    }
    if (action === 'relogin-vault-account') {
      const accountId = trigger.getAttribute('data-account-id');
      if (accountId !== null && accountId.trim().length > 0) {
        void handlers.onReloginAccount?.(accountId);
      }
    }
  };

  const onSubmit = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    if (rawTarget.getAttribute('data-form') === 'vault-entry') {
      event.preventDefault();
      void handlers.onSubmitEntry({
        label: readFormField(rawTarget, 'input[name="label"]'),
        email: readFormField(rawTarget, 'input[name="email"]'),
        password: readFormField(rawTarget, 'input[name="password"]'),
        note: readFormField(rawTarget, 'input[name="note"]'),
      });
    }
  };

  container.addEventListener('click', onClick);
  container.addEventListener('submit', onSubmit);

  return () => {
    container.removeEventListener('click', onClick);
    container.removeEventListener('submit', onSubmit);
  };
}
