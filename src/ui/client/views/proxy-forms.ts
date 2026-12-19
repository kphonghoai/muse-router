import {
  AdminApiClient,
  type BulkProxyImportResponse,
  type CreateProxyPayload,
  type MaskedProxyItem,
} from '../api-client.ts';
import { escapeSafeText, formatInteger, sanitizeDisplayText } from '../dom-utils.ts';
import { validateProxyHost, validateProxyPort } from '../formatters/proxy-bulk-parser.ts';

/** Active tab mode inside the Proxy Management forms panel. */
export type ProxyFormMode = 'single' | 'bulk';

/** Controlled values for the Add Single Proxy form. */
export interface SingleProxyFormValues {
  readonly type: 'HTTP';
  readonly host: string;
  readonly port: string;
  readonly username: string;
  readonly password: string;
  readonly displayName: string;
}

/** Complete UI state for the single-add and bulk-paste Proxy forms. */
export interface ProxyFormsState {
  readonly activeMode: ProxyFormMode;
  readonly singleValues: SingleProxyFormValues;
  readonly singleSubmitting: boolean;
  readonly singleError: string | null;
  readonly singleSuccessMessage: string | null;
  readonly bulkText: string;
  readonly bulkSubmitting: boolean;
  readonly bulkError: string | null;
  readonly bulkSummary: BulkProxyImportResponse | null;
}

/** Result returned by {@link submitSingleProxyForm}. */
export interface SingleProxySubmitResult {
  readonly nextState: ProxyFormsState;
  readonly createdProxy: MaskedProxyItem | null;
}

/** Result returned by {@link submitBulkProxyImport}. */
export interface BulkProxySubmitResult {
  readonly nextState: ProxyFormsState;
  readonly summary: BulkProxyImportResponse | null;
}

/** Minimal input/textarea shape cleared by {@link clearProxySecretInputs}. */
export interface ClearableProxyInputElement {
  readonly name: string;
  value: string;
}

const SECRET_PROXY_INPUT_NAMES = new Set<string>(['password', 'bulkText']);

function scrubSubmittedSecret(message: string, secret: string): string {
  const sanitized = sanitizeDisplayText(message);
  if (secret.length === 0) {
    return sanitized;
  }
  const encoded = encodeURIComponent(secret);
  let output = sanitized.split(secret).join('[REDACTED]');
  if (encoded !== secret) {
    output = output.split(encoded).join('[REDACTED]');
  }
  return output;
}

/**
 * Creates a clean initial {@link ProxyFormsState} defaulting to single HTTP proxy entry.
 */
export function createInitialProxyFormsState(): ProxyFormsState {
  return {
    activeMode: 'single',
    singleValues: {
      type: 'HTTP',
      host: '',
      port: '',
      username: '',
      password: '',
      displayName: '',
    },
    singleSubmitting: false,
    singleError: null,
    singleSuccessMessage: null,
    bulkText: '',
    bulkSubmitting: false,
    bulkError: null,
    bulkSummary: null,
  };
}

/**
 * Validates the Add Single Proxy form fields client-side (`IP/Host` required,
 * `Port` integer in `1`–`65535`). Returns a Vietnamese error message or `null`.
 */
export function validateSingleProxyFormValues(values: SingleProxyFormValues): string | null {
  const hostResult = validateProxyHost(values.host);
  if (!hostResult.ok) {
    return hostResult.reason;
  }
  const portResult = validateProxyPort(values.port);
  if (!portResult.ok) {
    return portResult.reason;
  }
  return null;
}

/**
 * Clears sensitive proxy password and bulk-paste textarea controls in the live DOM
 * while keeping non-secret fields untouched.
 */
export function clearProxySecretInputs(controls: Iterable<ClearableProxyInputElement>): void {
  for (const control of controls) {
    if (SECRET_PROXY_INPUT_NAMES.has(control.name)) {
      control.value = '';
    }
  }
}

/**
 * Submits the Add Single Proxy form to `POST /admin/api/proxies`.
 * Validates required `IP/Host` and numeric `Port` (`1`–`65535`) client-side before sending,
 * clears password and form inputs immediately on success, and never echoes raw passwords.
 */
export async function submitSingleProxyForm(
  apiClient: AdminApiClient,
  state: ProxyFormsState,
): Promise<SingleProxySubmitResult> {
  const values = state.singleValues;
  const hostCheck = validateProxyHost(values.host);
  if (!hostCheck.ok) {
    return {
      createdProxy: null,
      nextState: {
        ...state,
        singleValues: { ...values, password: '' },
        singleSubmitting: false,
        singleError: hostCheck.reason,
        singleSuccessMessage: null,
      },
    };
  }
  const portCheck = validateProxyPort(values.port);
  if (!portCheck.ok) {
    return {
      createdProxy: null,
      nextState: {
        ...state,
        singleValues: { ...values, password: '' },
        singleSubmitting: false,
        singleError: portCheck.reason,
        singleSuccessMessage: null,
      },
    };
  }

  const payload: CreateProxyPayload = {
    type: 'HTTP',
    host: hostCheck.host,
    port: portCheck.port,
    ...(values.username.trim().length > 0 ? { username: values.username.trim() } : {}),
    ...(values.password.length > 0 ? { password: values.password } : {}),
    ...(values.displayName.trim().length > 0 ? { displayName: values.displayName.trim() } : {}),
  };

  try {
    const response = await apiClient.createProxy(payload);
    const label =
      response.proxy.displayName !== null && response.proxy.displayName.trim().length > 0
        ? response.proxy.displayName.trim()
        : `${response.proxy.host}:${response.proxy.port}`;
    return {
      createdProxy: response.proxy,
      nextState: {
        ...state,
        singleValues: {
          type: 'HTTP',
          host: '',
          port: '',
          username: '',
          password: '',
          displayName: '',
        },
        singleSubmitting: false,
        singleError: null,
        singleSuccessMessage: sanitizeDisplayText(`Đã lưu proxy "${label}" thành công.`),
      },
    };
  } catch (error: unknown) {
    const rawMessage = error instanceof Error ? error.message : 'Không thể lưu proxy.';
    return {
      createdProxy: null,
      nextState: {
        ...state,
        singleValues: {
          ...values,
          password: '',
        },
        singleSubmitting: false,
        singleError: scrubSubmittedSecret(rawMessage, values.password),
        singleSuccessMessage: null,
      },
    };
  }
}

/**
 * Submits multi-line bulk proxy text to `POST /admin/api/proxies/bulk`.
 * Clears bulk textarea state on success and sanitizes all error reasons so raw proxy
 * passwords never appear in summaries or DOM output.
 */
export async function submitBulkProxyImport(
  apiClient: AdminApiClient,
  state: ProxyFormsState,
): Promise<BulkProxySubmitResult> {
  if (state.bulkText.trim().length === 0) {
    return {
      summary: null,
      nextState: {
        ...state,
        bulkSubmitting: false,
        bulkError: 'Vui lòng dán ít nhất một dòng proxy HTTP trước khi nhập.',
        bulkSummary: null,
      },
    };
  }

  try {
    const response = await apiClient.importProxiesBulk(state.bulkText);
    const sanitizedSummary: BulkProxyImportResponse = {
      importedCount: response.importedCount,
      skippedCount: response.skippedCount,
      invalidCount: response.invalidCount,
      proxies: response.proxies,
      errors: response.errors.map((item) => ({
        line: item.line,
        reason: sanitizeDisplayText(item.reason),
      })),
    };
    return {
      summary: sanitizedSummary,
      nextState: {
        ...state,
        bulkText: '',
        bulkSubmitting: false,
        bulkError: null,
        bulkSummary: sanitizedSummary,
      },
    };
  } catch (error: unknown) {
    const rawMessage = error instanceof Error ? error.message : 'Không thể nhập hàng loạt proxy.';
    return {
      summary: null,
      nextState: {
        ...state,
        bulkSubmitting: false,
        bulkError: sanitizeDisplayText(rawMessage),
        bulkSummary: null,
      },
    };
  }
}

function renderSingleProxyFormHtml(state: ProxyFormsState): string {
  const errorBanner =
    state.singleError !== null
      ? `<div class="banner banner--error" data-banner="proxy-single-error">${escapeSafeText(state.singleError)}</div>`
      : '';
  const successBanner =
    state.singleSuccessMessage !== null
      ? `<div class="banner banner--ok" data-banner="proxy-single-success">${escapeSafeText(state.singleSuccessMessage)}</div>`
      : '';

  const disabledAttr = state.singleSubmitting ? ' disabled' : '';
  const submitLabel = state.singleSubmitting ? 'Đang lưu...' : 'Lưu proxy';

  return (
    '<form class="form-stack" data-form="add-single-proxy" novalidate>' +
    errorBanner +
    successBanner +
    '<div class="form-grid-3">' +
    '<label class="form-field">' +
    '<span class="form-label">Loại proxy</span>' +
    '<select name="type" class="select">' +
    '<option value="HTTP" selected>HTTP</option>' +
    '</select>' +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">IP/Host <span class="required-mark">*</span></span>' +
    `<input type="text" name="host" class="input mono" autocomplete="off" required value="${escapeSafeText(state.singleValues.host)}" placeholder="VD: 172.111.171.94" />` +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Port <span class="required-mark">*</span></span>' +
    `<input type="number" name="port" class="input mono" min="1" max="65535" step="1" required value="${escapeSafeText(state.singleValues.port)}" placeholder="VD: 8080" />` +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Username <span class="muted-inline">(tuỳ chọn)</span></span>' +
    `<input type="text" name="username" class="input mono" autocomplete="off" value="${escapeSafeText(state.singleValues.username)}" placeholder="Tuỳ chọn" />` +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Password <span class="muted-inline">(tuỳ chọn)</span></span>' +
    '<input type="password" name="password" class="input mono" autocomplete="new-password" placeholder="Được ẩn mặc định" />' +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Tên gợi nhớ <span class="muted-inline">(tuỳ chọn)</span></span>' +
    `<input type="text" name="displayName" class="input" maxlength="80" value="${escapeSafeText(state.singleValues.displayName)}" placeholder="VD: proxy 1" />` +
    '</label>' +
    '</div>' +
    '<div class="action-group">' +
    `<button type="submit" class="btn btn--primary"${disabledAttr}>${submitLabel}</button>` +
    '<span class="muted-text">Mật khẩu proxy luôn được ẩn và không bao giờ hiển thị lại sau khi lưu.</span>' +
    '</div>' +
    '</form>'
  );
}

function renderBulkProxyFormHtml(state: ProxyFormsState): string {
  const errorBanner =
    state.bulkError !== null
      ? `<div class="banner banner--error" data-banner="proxy-bulk-error">${escapeSafeText(state.bulkError)}</div>`
      : '';

  let summaryBanner = '';
  if (state.bulkSummary !== null) {
    const summary = state.bulkSummary;
    const errorList =
      summary.errors.length > 0
        ? '<ul class="import-error-list">' +
          summary.errors
            .map(
              (item) =>
                `<li>Dòng ${formatInteger(item.line)}: ${escapeSafeText(item.reason)}</li>`,
            )
            .join('') +
          '</ul>'
        : '';
    const bannerClass = summary.invalidCount > 0 ? 'banner--warn' : 'banner--ok';
    summaryBanner =
      `<div class="banner ${bannerClass}" data-banner="proxy-bulk-summary">` +
      '<div>' +
      `<strong class="tabular-nums">Kết quả nhập hàng loạt: ${formatInteger(summary.importedCount)} đã nhập · ${formatInteger(summary.skippedCount)} trùng lặp · ${formatInteger(summary.invalidCount)} không hợp lệ</strong>` +
      errorList +
      '</div>' +
      '</div>';
  }

  const disabledAttr = state.bulkSubmitting ? ' disabled' : '';
  const submitLabel = state.bulkSubmitting ? 'Đang nhập...' : 'Nhập hàng loạt Proxy';

  return (
    '<form class="form-stack" data-form="import-proxies-bulk" novalidate>' +
    errorBanner +
    summaryBanner +
    '<label class="form-field">' +
    '<span class="form-label">Dán danh sách Proxy HTTP (mỗi dòng 1 proxy) <span class="required-mark">*</span></span>' +
    '<textarea name="bulkText" class="textarea mono" rows="5" autocomplete="off" spellcheck="false" ' +
    'placeholder="172.111.171.94:8080&#10;198.51.100.10:3128:username:password&#10;http://user:pass@203.0.113.20:8888"></textarea>' +
    '<span class="field-hint">Hỗ trợ các định dạng HTTP: <code>host:port</code>, <code>host:port:username:password</code>, hoặc <code>http://user:pass@host:port</code>. Mật khẩu proxy không bao giờ được hiển thị lại trong bảng hay thông báo lỗi.</span>' +
    '</label>' +
    '<div class="action-group">' +
    `<button type="submit" class="btn btn--primary"${disabledAttr}>${submitLabel}</button>` +
    '</div>' +
    '</form>'
  );
}

/**
 * Renders the Proxy Management creation panel supporting both the Add Single Proxy form
 * (`Loại proxy`, `IP/Host`, `Port`, `Username`, `Password`, `Tên gợi nhớ`, `Lưu proxy`)
 * and Bulk Multi-Line Paste Import.
 */
export function renderProxyFormsHtml(state: ProxyFormsState): string {
  const isSingle = state.activeMode === 'single';
  const activeFormHtml = isSingle
    ? renderSingleProxyFormHtml(state)
    : renderBulkProxyFormHtml(state);

  return (
    '<section class="panel" id="proxy-forms-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Thêm Proxy HTTP</h2>' +
    '<p class="panel-subtitle">Thêm từng proxy riêng lẻ hoặc dán nhiều dòng hàng loạt để gắn cho các tài khoản trong Account Pool.</p>' +
    '</div>' +
    '<div class="tab-group" role="tablist" aria-label="Chế độ thêm proxy">' +
    `<button type="button" role="tab" aria-selected="${isSingle ? 'true' : 'false'}" class="tab-btn${isSingle ? ' is-active' : ''}" data-action="switch-proxy-form-mode" data-mode="single">Thêm 1 Proxy</button>` +
    `<button type="button" role="tab" aria-selected="${!isSingle ? 'true' : 'false'}" class="tab-btn${!isSingle ? ' is-active' : ''}" data-action="switch-proxy-form-mode" data-mode="bulk">Nhập hàng loạt</button>` +
    '</div>' +
    '</div>' +
    activeFormHtml +
    '</section>'
  );
}
