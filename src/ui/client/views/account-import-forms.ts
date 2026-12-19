import {
  AdminApiClient,
  type BulkAccountImportResponse,
  type ImportAccountCookieStringPayload,
  type ImportAccountFieldsPayload,
  type MaskedAccountItem,
} from '../api-client.ts';
import { escapeSafeText, formatInteger, sanitizeDisplayText } from '../dom-utils.ts';

/** Active tab mode inside the Account Pool dual Cookie Import panel. */
export type CookieImportMode = 'fields' | 'cookie-string';

/** Form values for Mode A (Structured Cookie Fields). */
export interface CookieFieldsFormValues {
  readonly hatchSess: string;
  readonly hatchVml: string;
  readonly hatchGw: string;
  readonly hatchNativeAuthDevice: string;
  readonly label: string;
  readonly proxyId: string;
}

/** Form values for Mode B (Full Cookie String & Multi-Line Bulk Import). */
export interface CookieStringFormValues {
  readonly cookieString: string;
  readonly label: string;
  readonly proxyId: string;
}

/** Complete UI state for the dual Cookie Import panel. */
export interface AccountImportFormsState {
  readonly activeMode: CookieImportMode;
  readonly fieldsValues: CookieFieldsFormValues;
  readonly fieldsSubmitting: boolean;
  readonly fieldsError: string | null;
  readonly fieldsSuccessMessage: string | null;
  readonly cookieStringValues: CookieStringFormValues;
  readonly cookieStringSubmitting: boolean;
  readonly cookieStringError: string | null;
  readonly cookieStringSummary: BulkAccountImportResponse | null;
}

/** Result returned by {@link submitCookieFieldsImport}. */
export interface CookieFieldsSubmitResult {
  readonly nextState: AccountImportFormsState;
  readonly importedAccount: MaskedAccountItem | null;
}

/** Result returned by {@link submitCookieStringImport}. */
export interface CookieStringSubmitResult {
  readonly nextState: AccountImportFormsState;
  readonly summary: BulkAccountImportResponse | null;
}

/** Minimal input/textarea shape cleared by {@link clearFormSecretInputs}. */
export interface ClearableInputElement {
  readonly name: string;
  value: string;
}

const SECRET_INPUT_NAMES = new Set<string>([
  'hatch_sess',
  'hatch_vml',
  'hatch_gw',
  'hatch_native_auth_device',
  'cookieString',
]);

const DEFAULT_DIRECT_PROXY_OPTION_HTML = '<option value="direct">Không dùng (trực tiếp)</option>';

/**
 * Creates a clean initial state for the dual Cookie Import workflows.
 */
export function createInitialAccountImportFormsState(): AccountImportFormsState {
  return {
    activeMode: 'fields',
    fieldsValues: {
      hatchSess: '',
      hatchVml: '',
      hatchGw: '',
      hatchNativeAuthDevice: '',
      label: '',
      proxyId: 'direct',
    },
    fieldsSubmitting: false,
    fieldsError: null,
    fieldsSuccessMessage: null,
    cookieStringValues: {
      cookieString: '',
      label: '',
      proxyId: 'direct',
    },
    cookieStringSubmitting: false,
    cookieStringError: null,
    cookieStringSummary: null,
  };
}

/**
 * Validates Mode A structured cookie field inputs client-side before sending a network request.
 * Returns a Vietnamese error message when invalid, or `null` when valid.
 */
export function validateCookieFieldsInput(values: CookieFieldsFormValues): string | null {
  if (values.hatchSess.trim().length === 0) {
    return 'Trường hatch_sess là bắt buộc và không được để trống.';
  }
  return null;
}

/**
 * Clears raw sensitive cookie values from live DOM form controls immediately after a
 * successful import while leaving non-secret selector values (e.g., `proxyId`) intact.
 */
export function clearFormSecretInputs(controls: Iterable<ClearableInputElement>): void {
  for (const control of controls) {
    if (SECRET_INPUT_NAMES.has(control.name)) {
      control.value = '';
    }
  }
}

/**
 * Submits Mode A structured cookie fields to `POST /admin/api/accounts/import/fields`.
 * Rejects blank `hatch_sess` client-side, clears all sensitive fields immediately on success,
 * and surfaces sanitized server validation errors (including HTTP `422`) without exposing secrets.
 */
export async function submitCookieFieldsImport(
  apiClient: AdminApiClient,
  state: AccountImportFormsState,
): Promise<CookieFieldsSubmitResult> {
  const validationError = validateCookieFieldsInput(state.fieldsValues);
  if (validationError !== null) {
    return {
      importedAccount: null,
      nextState: {
        ...state,
        fieldsSubmitting: false,
        fieldsError: validationError,
        fieldsSuccessMessage: null,
      },
    };
  }

  const values = state.fieldsValues;
  const payload: ImportAccountFieldsPayload = {
    hatch_sess: values.hatchSess.trim(),
    ...(values.hatchVml.trim().length > 0 ? { hatch_vml: values.hatchVml.trim() } : {}),
    ...(values.hatchGw.trim().length > 0 ? { hatch_gw: values.hatchGw.trim() } : {}),
    ...(values.hatchNativeAuthDevice.trim().length > 0
      ? { hatch_native_auth_device: values.hatchNativeAuthDevice.trim() }
      : {}),
    ...(values.label.trim().length > 0 ? { label: values.label.trim() } : {}),
    ...(values.proxyId.trim().length > 0 ? { proxyId: values.proxyId.trim() } : {}),
  };

  try {
    const response = await apiClient.importAccountFields(payload);
    const displayName =
      response.account.label.trim().length > 0 ? response.account.label : response.account.id;
    return {
      importedAccount: response.account,
      nextState: {
        ...state,
        fieldsValues: {
          hatchSess: '',
          hatchVml: '',
          hatchGw: '',
          hatchNativeAuthDevice: '',
          label: '',
          proxyId: values.proxyId,
        },
        fieldsSubmitting: false,
        fieldsError: null,
        fieldsSuccessMessage: sanitizeDisplayText(
          `Đã nhập tài khoản "${displayName}" (${response.account.id}) thành công.`,
        ),
      },
    };
  } catch (error: unknown) {
    const rawMessage = error instanceof Error ? error.message : 'Không thể nhập cookie tài khoản.';
    return {
      importedAccount: null,
      nextState: {
        ...state,
        fieldsSubmitting: false,
        fieldsError: sanitizeDisplayText(rawMessage),
        fieldsSuccessMessage: null,
      },
    };
  }
}

/**
 * Submits Mode B single or multi-line bulk cookie strings to
 * `POST /admin/api/accounts/import/cookie-string`. Clears sensitive textarea state on success
 * and ensures zero raw cookie tokens appear in summary errors.
 */
export async function submitCookieStringImport(
  apiClient: AdminApiClient,
  state: AccountImportFormsState,
): Promise<CookieStringSubmitResult> {
  const values = state.cookieStringValues;
  if (values.cookieString.trim().length === 0) {
    return {
      summary: null,
      nextState: {
        ...state,
        cookieStringSubmitting: false,
        cookieStringError: 'Vui lòng dán ít nhất một chuỗi cookie chứa hatch_sess.',
        cookieStringSummary: null,
      },
    };
  }

  const payload: ImportAccountCookieStringPayload = {
    cookieString: values.cookieString,
    ...(values.label.trim().length > 0 ? { label: values.label.trim() } : {}),
    ...(values.proxyId.trim().length > 0 ? { proxyId: values.proxyId.trim() } : {}),
  };

  try {
    const summary = await apiClient.importAccountCookieString(payload);
    const sanitizedSummary: BulkAccountImportResponse = {
      importedCount: summary.importedCount,
      failedCount: summary.failedCount,
      accounts: summary.accounts,
      errors: summary.errors.map((item) => ({
        line: item.line,
        reason: sanitizeDisplayText(item.reason),
      })),
    };
    return {
      summary: sanitizedSummary,
      nextState: {
        ...state,
        cookieStringValues: {
          cookieString: '',
          label: '',
          proxyId: values.proxyId,
        },
        cookieStringSubmitting: false,
        cookieStringError: null,
        cookieStringSummary: sanitizedSummary,
      },
    };
  } catch (error: unknown) {
    const rawMessage = error instanceof Error ? error.message : 'Không thể nhập chuỗi cookie.';
    return {
      summary: null,
      nextState: {
        ...state,
        cookieStringSubmitting: false,
        cookieStringError: sanitizeDisplayText(rawMessage),
        cookieStringSummary: null,
      },
    };
  }
}

function renderModeAFieldsForm(
  state: AccountImportFormsState,
  proxyOptionsHtml: string,
): string {
  const errorBanner =
    state.fieldsError !== null
      ? `<div class="banner banner--error" data-banner="fields-import-error">${escapeSafeText(state.fieldsError)}</div>`
      : '';
  const successBanner =
    state.fieldsSuccessMessage !== null
      ? `<div class="banner banner--ok" data-banner="fields-import-success">${escapeSafeText(state.fieldsSuccessMessage)}</div>`
      : '';

  const disabledAttr = state.fieldsSubmitting ? ' disabled' : '';
  const submitText = state.fieldsSubmitting ? 'Đang nhập...' : 'Nhập tài khoản';

  return (
    '<form class="form-stack" data-form="import-cookie-fields" novalidate>' +
    errorBanner +
    successBanner +
    '<div class="form-grid-2">' +
    '<label class="form-field">' +
    '<span class="form-label"><code>hatch_sess</code> <span class="required-mark">*</span></span>' +
    '<input type="password" name="hatch_sess" class="input mono" autocomplete="off" required placeholder="Bắt buộc — dán giá trị hatch_sess" />' +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label"><code>hatch_vml</code> <span class="muted-inline">(tuỳ chọn)</span></span>' +
    '<input type="password" name="hatch_vml" class="input mono" autocomplete="off" placeholder="Tuỳ chọn" />' +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label"><code>hatch_gw</code> <span class="muted-inline">(tuỳ chọn)</span></span>' +
    '<input type="password" name="hatch_gw" class="input mono" autocomplete="off" placeholder="Tuỳ chọn" />' +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label"><code>hatch_native_auth_device</code> <span class="muted-inline">(tuỳ chọn)</span></span>' +
    '<input type="password" name="hatch_native_auth_device" class="input mono" autocomplete="off" placeholder="Tuỳ chọn" />' +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Tên gợi nhớ (Label) <span class="muted-inline">(tuỳ chọn)</span></span>' +
    `<input type="text" name="label" class="input" maxlength="80" value="${escapeSafeText(state.fieldsValues.label)}" placeholder="VD: Account Studio 01" />` +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Proxy ban đầu</span>' +
    `<select name="proxyId" class="select">${proxyOptionsHtml}</select>` +
    '</label>' +
    '</div>' +
    '<div class="action-group">' +
    `<button type="submit" class="btn btn--primary"${disabledAttr}>${submitText}</button>` +
    '<span class="muted-text">Các ô cookie nhạy cảm sẽ tự động xóa sạch ngay sau khi nhập thành công.</span>' +
    '</div>' +
    '</form>'
  );
}

function renderModeBCookieStringForm(
  state: AccountImportFormsState,
  proxyOptionsHtml: string,
): string {
  const errorBanner =
    state.cookieStringError !== null
      ? `<div class="banner banner--error" data-banner="cookie-string-error">${escapeSafeText(state.cookieStringError)}</div>`
      : '';

  let summaryBanner = '';
  if (state.cookieStringSummary !== null) {
    const summary = state.cookieStringSummary;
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
    summaryBanner =
      `<div class="banner ${summary.failedCount > 0 ? 'banner--warn' : 'banner--ok'}" data-banner="cookie-string-summary">` +
      '<div>' +
      `<strong class="tabular-nums">Kết quả nhập hàng loạt: ${formatInteger(summary.importedCount)} thành công · ${formatInteger(summary.failedCount)} thất bại</strong>` +
      errorList +
      '</div>' +
      '</div>';
  }

  const disabledAttr = state.cookieStringSubmitting ? ' disabled' : '';
  const submitText = state.cookieStringSubmitting ? 'Đang nhập...' : 'Nhập chuỗi Cookie';

  return (
    '<form class="form-stack" data-form="import-cookie-string" novalidate>' +
    errorBanner +
    summaryBanner +
    '<label class="form-field">' +
    '<span class="form-label">Chuỗi Cookie đầy đủ / Nhập hàng loạt nhiều khối (cách nhau 1 dòng trống) <span class="required-mark">*</span></span>' +
    '<textarea name="cookieString" class="textarea mono" rows="5" autocomplete="off" spellcheck="false" ' +
    'placeholder="hatch_sess=...; hatch_vml=...; hatch_gw=...&#10;&#10;hatch_sess=...; hatch_vml=..."></textarea>' +
    '<span class="field-hint">Hỗ trợ dán 1 chuỗi cookie đơn hoặc nhiều tài khoản hàng loạt (mỗi khối tài khoản cách nhau ít nhất 1 dòng trống và chứa <code>hatch_sess=...</code>). Giá trị cookie sẽ không bao giờ hiển thị lại trong thông báo lỗi.</span>' +
    '</label>' +
    '<div class="form-grid-2">' +
    '<label class="form-field">' +
    '<span class="form-label">Tiền tố tên gợi nhớ <span class="muted-inline">(tuỳ chọn)</span></span>' +
    `<input type="text" name="label" class="input" maxlength="80" value="${escapeSafeText(state.cookieStringValues.label)}" placeholder="VD: Batch US" />` +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Proxy mặc định cho các tài khoản mới</span>' +
    `<select name="proxyId" class="select">${proxyOptionsHtml}</select>` +
    '</label>' +
    '</div>' +
    '<div class="action-group">' +
    `<button type="submit" class="btn btn--primary"${disabledAttr}>${submitText}</button>` +
    '</div>' +
    '</form>'
  );
}

/**
 * Renders the dual Cookie Import panel (Mode A: Structured Cookie Fields &
 * Mode B: Full Cookie String / Multi-Line Bulk Import). Never interpolates raw
 * sensitive cookie tokens into rendered HTML attributes or error banners.
 */
export function renderAccountImportFormsHtml(
  state: AccountImportFormsState,
  proxyOptionsHtml: string = DEFAULT_DIRECT_PROXY_OPTION_HTML,
): string {
  const isFields = state.activeMode === 'fields';
  const activeFormHtml = isFields
    ? renderModeAFieldsForm(state, proxyOptionsHtml)
    : renderModeBCookieStringForm(state, proxyOptionsHtml);

  return (
    '<section class="panel" id="account-import-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Nhập tài khoản (Cookie Import)</h2>' +
    '<p class="panel-subtitle">Hỗ trợ 2 chế độ: nhập từng trường cookie chuẩn xác hoặc dán chuỗi cookie / nhập hàng loạt nhiều dòng.</p>' +
    '</div>' +
    '<div class="tab-group" role="tablist" aria-label="Chế độ nhập cookie">' +
    `<button type="button" role="tab" aria-selected="${isFields ? 'true' : 'false'}" class="tab-btn${isFields ? ' is-active' : ''}" data-action="switch-import-mode" data-mode="fields">Nhập từng trường</button>` +
    `<button type="button" role="tab" aria-selected="${!isFields ? 'true' : 'false'}" class="tab-btn${!isFields ? ' is-active' : ''}" data-action="switch-import-mode" data-mode="cookie-string">Chuỗi Cookie / Hàng loạt</button>` +
    '</div>' +
    '</div>' +
    activeFormHtml +
    '</section>'
  );
}
