import {
  AdminApiClient,
  type AccountPoolMeta,
  type MaskedAccountItem,
  type MaskedProxyItem,
  type ReloginJobItem,
} from '../api-client.ts';
import { escapeSafeText, sanitizeDisplayText } from '../dom-utils.ts';
import {
  DIRECT_PROXY_ID,
  renderAccountProxyDropdownHtml,
  renderProxySelectOptionsHtml,
} from '../formatters/proxy-option-format.ts';
import {
  type AccountImportFormsState,
  type CookieFieldsFormValues,
  type CookieImportMode,
  type CookieStringFormValues,
  createInitialAccountImportFormsState,
  renderAccountImportFormsHtml,
} from './account-import-forms.ts';
import {
  type AccountRowProxyFeedback,
  type AccountTestRowFeedback,
  type DeleteConfirmationState,
  type ExportWarningState,
  type PoolJsonImportState,
  renderAccountPoolTableHtml,
} from './account-pool-table.ts';
import type { DelegatedEventRoot } from './dashboard-home.ts';

/** Loaded data bundle fetched for the Account Pool (`#/accounts`) page. */
export interface LoadedAccountPoolData {
  readonly accounts: readonly MaskedAccountItem[];
  readonly poolMeta: AccountPoolMeta;
  readonly proxies: readonly MaskedProxyItem[];
  readonly reloginJobByAccountId?: Readonly<Record<string, ReloginJobItem>>;
  readonly proxiesUnavailable: boolean;
  readonly errorMessage: string | null;
}

/** Complete interactive view state for the Account Pool (`#/accounts`) page. */
export interface AccountPoolPageState {
  readonly accounts: readonly MaskedAccountItem[];
  readonly poolMeta: AccountPoolMeta;
  readonly proxies: readonly MaskedProxyItem[];
  readonly reloginJobByAccountId?: Readonly<Record<string, ReloginJobItem>>;
  readonly proxiesUnavailable: boolean;
  readonly importForms: AccountImportFormsState;
  readonly pendingAccountIds: ReadonlySet<string>;
  readonly proxyFeedbackByAccountId: Readonly<Record<string, AccountRowProxyFeedback>>;
  readonly testFeedbackByAccountId: Readonly<Record<string, AccountTestRowFeedback>>;
  readonly deleteConfirm: DeleteConfirmationState | null;
  readonly exportWarning: ExportWarningState;
  readonly poolJsonImport: PoolJsonImportState;
  readonly errorMessage: string | null;
}

/** Interactive action callbacks wired by {@link bindAccountPoolPageEvents}. */
export interface AccountPoolPageActionHandlers {
  readonly onSwitchImportMode: (mode: CookieImportMode) => void;
  readonly onSubmitCookieFields: (values: CookieFieldsFormValues) => Promise<void> | void;
  readonly onSubmitCookieString: (values: CookieStringFormValues) => Promise<void> | void;
  readonly onChangeAccountProxy: (accountId: string, nextProxyId: string) => Promise<void> | void;
  readonly onToggleAccount: (accountId: string) => Promise<void> | void;
  readonly onRequestDeleteAccount: (accountId: string, label: string) => void;
  readonly onConfirmDeleteAccount: (accountId: string) => Promise<void> | void;
  readonly onCancelDeleteAccount: () => void;
  readonly onOpenExportWarning: () => void;
  readonly onConfirmExportPool: () => Promise<void> | void;
  readonly onCancelExportWarning: () => void;
  readonly onImportPoolJsonFile: (rawJsonText: string) => Promise<void> | void;
  readonly onRunAccountTest: (
    accountId: string,
    kind: 'cookie' | 'video',
  ) => Promise<void> | void;
  readonly onReloginAccount?: (accountId: string) => Promise<void> | void;
}

interface DelegatedFormFieldLike {
  readonly value?: string;
}

interface DelegatedFileLike {
  text(): Promise<string>;
}

interface DelegatedControlLike {
  readonly value?: string;
  readonly files?: ArrayLike<DelegatedFileLike> | null;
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

/**
 * Loads Account Pool accounts and registered proxies in parallel.
 * Tolerates proxy backend unavailability (`404`/`501`/network error) while keeping
 * Account Pool management fully functional with `"Không dùng (trực tiếp)"`.
 */
export async function loadAccountPoolPageData(
  apiClient: AdminApiClient,
): Promise<LoadedAccountPoolData> {
  const [accountsRes, proxiesRes, reloginRes] = await Promise.allSettled([
    apiClient.listAccounts(),
    apiClient.listProxies(),
    apiClient.getGlobalReloginStatus(),
  ]);

  const accounts = accountsRes.status === 'fulfilled' ? accountsRes.value.accounts : [];
  const poolMeta: AccountPoolMeta =
    accountsRes.status === 'fulfilled'
      ? accountsRes.value.poolMeta
      : { totalRequests: 0, totalSuccesses: 0, totalFailures: 0 };

  const proxies = proxiesRes.status === 'fulfilled' ? proxiesRes.value.proxies : [];
  const proxiesUnavailable = proxiesRes.status === 'rejected';
  const reloginJobByAccountId: Record<string, ReloginJobItem> = {};
  if (reloginRes.status === 'fulfilled' && Array.isArray(reloginRes.value.jobs)) {
    for (const job of reloginRes.value.jobs) {
      if (reloginJobByAccountId[job.accountId] === undefined) {
        reloginJobByAccountId[job.accountId] = job;
      }
    }
  }

  let errorMessage: string | null = null;
  if (accountsRes.status === 'rejected') {
    const reason =
      accountsRes.reason instanceof Error
        ? accountsRes.reason.message
        : 'Không thể tải danh sách tài khoản.';
    errorMessage = sanitizeDisplayText(reason);
  }

  return {
    accounts,
    poolMeta,
    proxies,
    reloginJobByAccountId,
    proxiesUnavailable,
    errorMessage,
  };
}

/**
 * Constructs initial {@link AccountPoolPageState} from loaded API data.
 */
export function createAccountPoolPageState(loaded: LoadedAccountPoolData): AccountPoolPageState {
  return {
    accounts: loaded.accounts,
    poolMeta: loaded.poolMeta,
    proxies: loaded.proxies,
    proxiesUnavailable: loaded.proxiesUnavailable,
    importForms: createInitialAccountImportFormsState(),
    pendingAccountIds: new Set<string>(),
    proxyFeedbackByAccountId: {},
    testFeedbackByAccountId: {},
    reloginJobByAccountId: loaded.reloginJobByAccountId ?? {},
    deleteConfirm: null,
    exportWarning: {
      open: false,
      exporting: false,
      feedback: null,
      error: null,
    },
    poolJsonImport: {
      importing: false,
      summary: null,
      error: null,
    },
    errorMessage: loaded.errorMessage,
  };
}

/**
 * Updates an account's assigned proxy via `PATCH /admin/api/accounts/:id` with immediate
 * saving feedback, updated saved state on success, and deterministic rollback on API failure.
 */
export async function assignAccountProxy(
  apiClient: AdminApiClient,
  state: AccountPoolPageState,
  accountId: string,
  nextProxyId: string,
  onStateChange?: (nextState: AccountPoolPageState) => void,
): Promise<AccountPoolPageState> {
  const existing = state.accounts.find((account) => account.id === accountId);
  if (existing === undefined) {
    return state;
  }

  const normalizedNext = nextProxyId.trim().length > 0 ? nextProxyId.trim() : DIRECT_PROXY_ID;
  const previousProxyId = existing.proxyId;

  const nextPending = new Set(state.pendingAccountIds);
  nextPending.add(accountId);

  const savingState: AccountPoolPageState = {
    ...state,
    accounts: state.accounts.map((account) =>
      account.id === accountId ? { ...account, proxyId: normalizedNext } : account,
    ),
    pendingAccountIds: nextPending,
    proxyFeedbackByAccountId: {
      ...state.proxyFeedbackByAccountId,
      [accountId]: { status: 'saving', message: 'Đang lưu...' },
    },
    errorMessage: null,
  };
  onStateChange?.(savingState);

  try {
    const updated = await apiClient.updateAccount(accountId, { proxyId: normalizedNext });
    const clearedPending = new Set(savingState.pendingAccountIds);
    clearedPending.delete(accountId);

    const savedState: AccountPoolPageState = {
      ...savingState,
      accounts: savingState.accounts.map((account) =>
        account.id === accountId ? updated.account : account,
      ),
      pendingAccountIds: clearedPending,
      proxyFeedbackByAccountId: {
        ...savingState.proxyFeedbackByAccountId,
        [accountId]: { status: 'saved', message: 'Đã lưu' },
      },
      errorMessage: null,
    };
    onStateChange?.(savedState);
    return savedState;
  } catch (error: unknown) {
    const clearedPending = new Set(savingState.pendingAccountIds);
    clearedPending.delete(accountId);
    const rawReason = error instanceof Error ? error.message : 'Không thể cập nhật proxy.';
    const safeReason = sanitizeDisplayText(rawReason);

    const rolledBackState: AccountPoolPageState = {
      ...savingState,
      accounts: savingState.accounts.map((account) =>
        account.id === accountId ? { ...account, proxyId: previousProxyId } : account,
      ),
      pendingAccountIds: clearedPending,
      proxyFeedbackByAccountId: {
        ...savingState.proxyFeedbackByAccountId,
        [accountId]: { status: 'error', message: safeReason },
      },
      errorMessage: safeReason,
    };
    onStateChange?.(rolledBackState);
    return rolledBackState;
  }
}

/**
 * Renders the full Account Pool (`#/accounts`) screen combining dual Cookie Import workflows,
 * KPI stats, LRU rotation indicators, inline per-account proxy dropdowns, diagnostic tests,
 * enable/disable toggles, delete confirmation, and Pool JSON import/export.
 */
export function renderAccountPoolPageHtml(state: AccountPoolPageState): string {
  const errorBanner =
    state.errorMessage !== null
      ? `<div class="banner banner--error" data-banner="account-pool-error">${escapeSafeText(state.errorMessage)}</div>`
      : '';

  const proxyWarningBanner = state.proxiesUnavailable
    ? '<div class="banner banner--info" data-banner="proxies-unavailable">' +
      'Danh sách Proxy chưa sẵn sàng; hiện chỉ hiển thị lựa chọn "Không dùng (trực tiếp)".' +
      '</div>'
    : '';

  const activeImportProxyId =
    state.importForms.activeMode === 'fields'
      ? state.importForms.fieldsValues.proxyId
      : state.importForms.cookieStringValues.proxyId;
  const importProxyOptionsHtml = renderProxySelectOptionsHtml(state.proxies, activeImportProxyId);

  const importPanelHtml = renderAccountImportFormsHtml(state.importForms, importProxyOptionsHtml);
  const tableHtml = renderAccountPoolTableHtml({
    accounts: state.accounts,
    poolMeta: state.poolMeta,
    proxies: state.proxies,
    pendingAccountIds: state.pendingAccountIds,
    proxyFeedbackByAccountId: state.proxyFeedbackByAccountId,
    testFeedbackByAccountId: state.testFeedbackByAccountId,
    reloginJobByAccountId: state.reloginJobByAccountId,
    deleteConfirm: state.deleteConfirm,
    exportWarning: state.exportWarning,
    poolJsonImport: state.poolJsonImport,
    renderProxyCell: (account) =>
      renderAccountProxyDropdownHtml(account, state.proxies, state.pendingAccountIds.has(account.id)),
  });

  return errorBanner + proxyWarningBanner + importPanelHtml + tableHtml;
}

/**
 * Attaches delegated `click`, `submit`, and `change` event listeners for the Account Pool page
 * and returns a cleanup handle.
 */
export function bindAccountPoolPageEvents(
  container: DelegatedEventRoot,
  handlers: AccountPoolPageActionHandlers,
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
    if (action === 'switch-import-mode') {
      const mode = trigger.getAttribute('data-mode');
      if (mode === 'fields' || mode === 'cookie-string') {
        handlers.onSwitchImportMode(mode);
      }
      return;
    }
    if (action === 'toggle-account') {
      const accountId = trigger.getAttribute('data-account-id');
      if (accountId !== null && accountId.length > 0) {
        void handlers.onToggleAccount(accountId);
      }
      return;
    }
    if (action === 'request-delete-account') {
      const accountId = trigger.getAttribute('data-account-id');
      const label = trigger.getAttribute('data-account-label') ?? '';
      if (accountId !== null && accountId.length > 0) {
        handlers.onRequestDeleteAccount(accountId, label);
      }
      return;
    }
    if (action === 'confirm-delete-account') {
      const accountId = trigger.getAttribute('data-account-id');
      if (accountId !== null && accountId.length > 0) {
        void handlers.onConfirmDeleteAccount(accountId);
      }
      return;
    }
    if (action === 'cancel-delete-account') {
      handlers.onCancelDeleteAccount();
      return;
    }
    if (action === 'open-export-warning') {
      handlers.onOpenExportWarning();
      return;
    }
    if (action === 'confirm-export-pool') {
      void handlers.onConfirmExportPool();
      return;
    }
    if (action === 'cancel-export-pool') {
      handlers.onCancelExportWarning();
      return;
    }
    if (action === 'test-cookie' || action === 'test-video') {
      const accountId = trigger.getAttribute('data-account-id');
      if (accountId !== null && accountId.length > 0) {
        void handlers.onRunAccountTest(accountId, action === 'test-cookie' ? 'cookie' : 'video');
      }
      return;
    }
    if (action === 'relogin-account') {
      const accountId = trigger.getAttribute('data-account-id');
      if (accountId !== null && accountId.length > 0) {
        void handlers.onReloginAccount?.(accountId);
      }
    }
  };

  const onSubmit = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    const formName = rawTarget.getAttribute('data-form');
    if (formName === 'import-cookie-fields') {
      event.preventDefault();
      void handlers.onSubmitCookieFields({
        hatchSess: readFormField(rawTarget, 'input[name="hatch_sess"]'),
        hatchVml: readFormField(rawTarget, 'input[name="hatch_vml"]'),
        hatchGw: readFormField(rawTarget, 'input[name="hatch_gw"]'),
        hatchNativeAuthDevice: readFormField(rawTarget, 'input[name="hatch_native_auth_device"]'),
        label: readFormField(rawTarget, 'input[name="label"]'),
        proxyId: readFormField(rawTarget, 'select[name="proxyId"]', DIRECT_PROXY_ID),
      });
      return;
    }
    if (formName === 'import-cookie-string') {
      event.preventDefault();
      void handlers.onSubmitCookieString({
        cookieString: readFormField(rawTarget, 'textarea[name="cookieString"]'),
        label: readFormField(rawTarget, 'input[name="label"]'),
        proxyId: readFormField(rawTarget, 'select[name="proxyId"]', DIRECT_PROXY_ID),
      });
    }
  };

  const onChange = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    if (rawTarget.getAttribute('data-action') === 'change-account-proxy') {
      const accountId = rawTarget.getAttribute('data-account-id');
      const nextProxyId = typeof rawTarget.value === 'string' ? rawTarget.value : DIRECT_PROXY_ID;
      if (accountId !== null && accountId.length > 0) {
        void handlers.onChangeAccountProxy(accountId, nextProxyId);
      }
      return;
    }
    if (rawTarget.getAttribute('data-input') === 'import-pool-json') {
      const file = rawTarget.files?.[0];
      if (file !== undefined && typeof file.text === 'function') {
        void file.text().then((rawJsonText) => handlers.onImportPoolJsonFile(rawJsonText));
      }
    }
  };

  container.addEventListener('click', onClick);
  container.addEventListener('submit', onSubmit);
  container.addEventListener('change', onChange);

  return () => {
    container.removeEventListener('click', onClick);
    container.removeEventListener('submit', onSubmit);
    container.removeEventListener('change', onChange);
  };
}
