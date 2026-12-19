import {
  AdminApiClient,
  AdminApiError,
  type IntakeProtonRouteId,
  type IntakeRecordItem,
  type IntakeRouteAllocationEntry,
  type IntakeRouteAllocationSnapshot,
  type IntakeStatusValue,
  type IntakeStepItem,
  type IntakeStepStatusValue,
} from '../api-client.ts';
import { escapeSafeText, formatInteger, sanitizeDisplayText } from '../dom-utils.ts';
import type { DelegatedEventRoot } from './dashboard-home.ts';

/** Non-sensitive form values for the `gmail_create` step. */
export interface IntakeGmailStartFormValues {
  readonly displayName: string;
  readonly username: string;
  readonly birthDate: string;
  readonly route: IntakeProtonRouteId;
}

/** Form values collected when starting a new Intake Wizard session (password is write-only). */
export interface IntakeStartFormValues {
  readonly email: string;
  readonly password: string;
  readonly route: IntakeProtonRouteId;
}

/** Loaded API payload bundle for the `Thêm nick mới` (`#/intake`) screen. */
export interface LoadedIntakePageData {
  readonly intakes: readonly IntakeRecordItem[];
  readonly total: number;
  readonly routeAllocation: IntakeRouteAllocationSnapshot | null;
  readonly dailyCreatedCount: number;
  readonly todayDate: string;
  readonly dailyLimitReminder: string;
  readonly nextSuggestion: {
    readonly slotNumber: number;
    readonly slot: string;
    readonly proposedName: string;
  } | null;
  readonly backendUnavailable: boolean;
  readonly errorMessage: string | null;
}

/** Complete interactive view state for the `Thêm nick mới` (`#/intake`) screen. */
export interface IntakePageState {
  readonly intakes: readonly IntakeRecordItem[];
  readonly total: number;
  readonly routeAllocation: IntakeRouteAllocationSnapshot | null;
  readonly dailyCreatedCount: number;
  readonly todayDate: string;
  readonly dailyLimitReminder: string;
  readonly nextSuggestion: {
    readonly slotNumber: number;
    readonly slot: string;
    readonly proposedName: string;
  } | null;
  readonly selectedIntakeId: string | null;
  readonly formEmail: string;
  readonly selectedRoute: IntakeProtonRouteId;
  readonly formErrorMessage: string | null;
  readonly actionNotice: string | null;
  readonly refreshing: boolean;
  readonly submitting: boolean;
  readonly backendUnavailable: boolean;
  readonly errorMessage: string | null;
}

/** Interactive action callbacks wired by {@link bindIntakePageEvents}. */
export interface IntakePageActionHandlers {
  readonly onStartGmailIntake?: (
    values: IntakeGmailStartFormValues,
  ) => Promise<void> | void;
  readonly onRunGmailCreate?: (id: string, dryRun: boolean) => Promise<void> | void;
  readonly onConfirmGmail?: (
    id: string,
    email: string,
    password: string,
  ) => Promise<void> | void;
  readonly onStartIntake: (values: IntakeStartFormValues) => Promise<void> | void;
  readonly onChangeRoute: (route: IntakeProtonRouteId) => void;
  readonly onSelectIntake: (id: string) => void;
  readonly onRunIntake: (id: string) => Promise<void> | void;
  readonly onDryRunIntake: (id: string) => Promise<void> | void;
  readonly onResumeIntake: (id: string) => Promise<void> | void;
  readonly onAdvanceStep: (id: string, step: number) => Promise<void> | void;
  readonly onConfirmName: (
    id: string,
    name: string,
    museNameApplied: boolean,
  ) => Promise<void> | void;
  readonly onDeleteIntake: (id: string) => Promise<void> | void;
  readonly onRefresh: () => Promise<void> | void;
}

interface DelegatedFormFieldLike {
  readonly value?: string;
  readonly checked?: boolean;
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

function readFormCheckbox(form: DelegatedControlLike, selector: string): boolean {
  if (typeof form.querySelector !== 'function') {
    return false;
  }
  const node = form.querySelector(selector);
  return node?.checked === true;
}

function isProtonRouteId(value: string): value is IntakeProtonRouteId {
  return (
    value === 'direct' ||
    value === 'vancouver' ||
    value === 'tokyo' ||
    value === 'singapore'
  );
}

function formatIntakeStatusBadge(status: IntakeStatusValue): string {
  switch (status) {
    case 'completed':
      return '<span class="badge badge--ok">Hoàn tất</span>';
    case 'waiting_user':
      return '<span class="badge badge--warn">Chờ Đại Ka xác minh</span>';
    case 'failed':
      return '<span class="badge badge--error">Lỗi</span>';
    case 'in_progress':
      return '<span class="badge badge--cyan">Đang xử lý</span>';
  }
}

function formatStepStatusBadge(status: IntakeStepStatusValue): string {
  switch (status) {
    case 'completed':
      return '<span class="badge badge--ok">Xong</span>';
    case 'waiting_user':
      return '<span class="badge badge--warn">Chờ xác minh</span>';
    case 'in_progress':
      return '<span class="badge badge--cyan">Đang mở</span>';
    case 'failed':
      return '<span class="badge badge--error">Lỗi</span>';
    case 'pending':
      return '<span class="badge badge--muted">Chờ</span>';
  }
}

function resolveRouteLabel(
  routeId: IntakeProtonRouteId,
  allocation: IntakeRouteAllocationSnapshot | null,
): string {
  const matched = allocation?.routes.find((item) => item.id === routeId);
  if (matched !== undefined) {
    return matched.label;
  }
  switch (routeId) {
    case 'direct':
      return 'LA Direct';
    case 'vancouver':
      return 'Vancouver';
    case 'tokyo':
      return 'Tokyo';
    case 'singapore':
      return 'Singapore';
  }
}

/**
 * Loads Intake Wizard records and Proton route allocation counts from `GET /admin/api/intake`.
 * Gracefully handles `404`/`501` backend unavailability without throwing.
 */
export async function loadIntakePageData(
  apiClient: AdminApiClient,
): Promise<LoadedIntakePageData> {
  try {
    const response = await apiClient.listIntakes();
    const intakes = Array.isArray(response.intakes) ? response.intakes : [];
    const total =
      typeof response.total === 'number' && Number.isFinite(response.total)
        ? response.total
        : intakes.length;
    return {
      intakes,
      total,
      routeAllocation: response.routeAllocation ?? null,
      dailyCreatedCount: response.dailyCreatedCount ?? 0,
      todayDate: response.todayDate ?? '',
      dailyLimitReminder:
        response.dailyLimitReminder ??
        'Nhắc nhở: tối đa 1 nick/ngày để tránh Google/Meta đánh dấu lạm dụng.',
      nextSuggestion: response.nextSuggestion ?? null,
      backendUnavailable: false,
      errorMessage: null,
    };
  } catch (error: unknown) {
    if (error instanceof AdminApiError && (error.statusCode === 404 || error.statusCode === 501)) {
      return {
        intakes: [],
        total: 0,
        routeAllocation: null,
        dailyCreatedCount: 0,
        todayDate: '',
        dailyLimitReminder: 'Nhắc nhở: tối đa 1 nick/ngày.',
        nextSuggestion: null,
        backendUnavailable: true,
        errorMessage: null,
      };
    }
    const message = error instanceof Error ? error.message : 'Không thể tải danh sách Intake.';
    return {
      intakes: [],
      total: 0,
      routeAllocation: null,
      dailyCreatedCount: 0,
      todayDate: '',
      dailyLimitReminder: 'Nhắc nhở: tối đa 1 nick/ngày.',
      nextSuggestion: null,
      backendUnavailable: false,
      errorMessage: sanitizeDisplayText(message),
    };
  }
}

/**
 * Constructs initial {@link IntakePageState} from loaded API data, defaulting the route
 * selector to the allocator's least-loaded recommended Proton route.
 */
export function createIntakePageState(
  loaded: LoadedIntakePageData,
  preferredIntakeId: string | null = null,
): IntakePageState {
  const recommendedRoute = loaded.routeAllocation?.recommendedRoute ?? 'vancouver';
  const matchedSelected =
    preferredIntakeId !== null &&
    loaded.intakes.some((item) => item.id === preferredIntakeId)
      ? preferredIntakeId
      : (loaded.intakes[0]?.id ?? null);

  return {
    intakes: loaded.intakes,
    total: loaded.total,
    routeAllocation: loaded.routeAllocation,
    dailyCreatedCount: loaded.dailyCreatedCount,
    todayDate: loaded.todayDate,
    dailyLimitReminder: loaded.dailyLimitReminder,
    nextSuggestion: loaded.nextSuggestion,
    selectedIntakeId: matchedSelected,
    formEmail: '',
    selectedRoute: recommendedRoute,
    formErrorMessage: null,
    actionNotice: null,
    refreshing: false,
    submitting: false,
    backendUnavailable: loaded.backendUnavailable,
    errorMessage: loaded.errorMessage,
  };
}

/**
 * Returns updated {@link IntakePageState} when the operator changes the route dropdown.
 */
export function selectIntakeRouteOption(
  state: IntakePageState,
  route: IntakeProtonRouteId,
): IntakePageState {
  return {
    ...state,
    selectedRoute: route,
  };
}

/**
 * Returns updated {@link IntakePageState} when the operator selects an intake from the list.
 */
export function selectActiveIntake(state: IntakePageState, id: string): IntakePageState {
  if (!state.intakes.some((item) => item.id === id)) {
    return state;
  }
  return {
    ...state,
    selectedIntakeId: id,
    actionNotice: null,
  };
}

/**
 * Refreshes intake records and route allocation from the station API while preserving selection.
 */
export async function refreshIntakePage(
  apiClient: AdminApiClient,
  state: IntakePageState,
  onStateChange?: (nextState: IntakePageState) => void,
): Promise<IntakePageState> {
  const loadingState: IntakePageState = {
    ...state,
    refreshing: true,
    errorMessage: null,
  };
  onStateChange?.(loadingState);

  const loaded = await loadIntakePageData(apiClient);
  const nextState: IntakePageState = {
    ...createIntakePageState(loaded, state.selectedIntakeId),
    selectedRoute: state.selectedRoute,
    formEmail: state.formEmail,
    refreshing: false,
  };
  onStateChange?.(nextState);
  return nextState;
}

function renderRouteCardsHtml(allocation: IntakeRouteAllocationSnapshot | null): string {
  if (allocation === null) {
    return '';
  }
  const cards = allocation.routes
    .map((entry: IntakeRouteAllocationEntry) => {
      const classes = [
        'intake-route-card',
        entry.recommended ? 'intake-route-card--recommended' : '',
        entry.crowded ? 'intake-route-card--crowded' : '',
      ]
        .filter((cls) => cls.length > 0)
        .join(' ');
      const badges = [
        entry.recommended ? '<span class="badge badge--ok">Đề xuất</span>' : '',
        entry.crowded ? '<span class="badge badge--warn">Đông</span>' : '',
      ]
        .filter((item) => item.length > 0)
        .join(' ');
      return (
        `<div class="${classes}" data-route-card="${escapeSafeText(entry.id)}">` +
        `<div class="action-group"><strong>${escapeSafeText(entry.label)}</strong> ${badges}</div>` +
        `<div class="table-subtext">${escapeSafeText(entry.region)}</div>` +
        `<div class="tabular-nums">${formatInteger(entry.totalCount)} nick (Pool: ${formatInteger(entry.poolCount)} · Vault: ${formatInteger(entry.vaultCount)})</div>` +
        '</div>'
      );
    })
    .join('');

  return `<div class="intake-route-grid">${cards}</div>`;
}

function renderIntakeStartFormHtml(state: IntakePageState): string {
  const allocation = state.routeAllocation;
  const routes = allocation?.routes ?? [];
  const selectedEntry = routes.find((item) => item.id === state.selectedRoute);

  const routeOptions =
    routes.length > 0
      ? routes
          .map((entry) => {
            const suffix = entry.recommended
              ? ' · Đề xuất ít nick nhất'
              : entry.crowded
                ? ' · Cảnh báo đông'
                : '';
            const selectedAttr = entry.id === state.selectedRoute ? ' selected' : '';
            return `<option value="${escapeSafeText(entry.id)}"${selectedAttr}>${escapeSafeText(entry.label)} (${formatInteger(entry.totalCount)} nick${suffix})</option>`;
          })
          .join('')
      : '<option value="vancouver" selected>Vancouver (Đề xuất)</option>' +
        '<option value="tokyo">Tokyo</option>' +
        '<option value="singapore">Singapore</option>' +
        '<option value="direct">LA Direct</option>';

  const crowdedBanner =
    selectedEntry !== undefined && selectedEntry.warning !== null
      ? `<div class="banner banner--warn" data-banner="intake-route-warning">${escapeSafeText(selectedEntry.warning)}</div>`
      : '';
  const capacityBanner =
    allocation !== null && allocation.capacityWarning !== null
      ? `<div class="banner banner--warn" data-banner="intake-capacity-warning">${escapeSafeText(allocation.capacityWarning)}</div>`
      : '';
  const formErrorBanner =
    state.formErrorMessage !== null
      ? `<div class="banner banner--error" data-banner="intake-form-error">${escapeSafeText(state.formErrorMessage)}</div>`
      : '';

  const nextHint =
    state.nextSuggestion !== null
      ? `Slot dự kiến: ${escapeSafeText(state.nextSuggestion.slot)} · Tên Gà Con: ${escapeSafeText(state.nextSuggestion.proposedName)}`
      : '';
  const submitDisabled = state.submitting ? ' disabled' : '';
  const submitLabel = state.submitting ? 'Đang khởi tạo...' : 'Bắt đầu nạp nick';

  return (
    renderRouteCardsHtml(allocation) +
    crowdedBanner +
    capacityBanner +
    formErrorBanner +
    '<form class="form-stack" data-form="intake-start" novalidate>' +
    '<h3 class="panel-subtitle">Bước 1–3: Nhập thông tin Gmail mới & chọn route Proton</h3>' +
    `<p class="muted-text">${nextHint}</p>` +
    '<div class="form-grid-3">' +
    '<label class="form-field">' +
    '<span class="form-label">Email Gmail mới <span class="required-mark">*</span></span>' +
    `<input type="email" name="email" class="input mono" autocomplete="off" required value="${escapeSafeText(state.formEmail)}" placeholder="VD: newnick@gmail.com" />` +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Mật khẩu (write-only vào Vault)</span>' +
    '<input type="password" name="password" class="input mono" autocomplete="new-password" value="" placeholder="Chỉ ghi Vault, không hiện lại" />' +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Route Proton</span>' +
    `<select name="route" class="input" data-action="intake-route-select">${routeOptions}</select>` +
    '</label>' +
    '</div>' +
    '<div class="action-group">' +
    `<button type="submit" class="btn btn--primary btn--sm"${submitDisabled}>${submitLabel}</button>` +
    '</div>' +
    '</form>' +
    '<form class="form-stack" data-form="intake-start-gmail" novalidate>' +
    '<h3 class="panel-subtitle">Bước 1 gmail_create: Chưa có Gmail — tạo mới trước khi nạp nick</h3>' +
    '<p class="muted-text">Chỉ nhập thông tin không nhạy cảm. Station mở accounts.google.com/signup đúng Chrome profile/route/timezone, điền tên/username, rồi DỪNG chờ Đại Ka tự nhập SĐT/mã xác thực/mật khẩu/CAPTCHA trên màn hình VPS. Không bypass CAPTCHA, không thuê SIM, 1 nick/lần.</p>' +
    '<div class="form-grid-3">' +
    '<label class="form-field">' +
    '<span class="form-label">Tên hiển thị <span class="required-mark">*</span></span>' +
    '<input type="text" name="displayName" class="input" autocomplete="off" required placeholder="VD: Nguyen Van A" />' +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Username Gmail mong muốn <span class="required-mark">*</span></span>' +
    '<input type="text" name="username" class="input mono" autocomplete="off" required placeholder="VD: newnick2026" />' +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Ngày sinh (nếu cần)</span>' +
    '<input type="date" name="birthDate" class="input" />' +
    '</label>' +
    '<label class="form-field">' +
    '<span class="form-label">Route Proton</span>' +
    `<select name="gmailRoute" class="input">${routeOptions}</select>` +
    '</label>' +
    '</div>' +
    '<div class="action-group">' +
    `<button type="submit" class="btn btn--primary btn--sm"${submitDisabled}>Bắt đầu tạo Gmail (gmail_create)</button>` +
    '</div>' +
    '</form>'
  );
}

function renderStepRowHtml(
  intake: IntakeRecordItem,
  step: IntakeStepItem,
): string {
  const safeId = escapeSafeText(intake.id);
  const stepClass =
    step.status === 'waiting_user'
      ? 'intake-step intake-step--waiting'
      : step.status === 'completed'
        ? 'intake-step intake-step--completed'
        : 'intake-step';
  const detailText =
    step.detail !== null && step.detail.trim().length > 0
      ? `<div class="table-subtext">${escapeSafeText(step.detail)}</div>`
      : '';

  let stepActionBtn = '';
  if (step.step >= 4 && step.step <= 7) {
    const label =
      step.step === 5 && step.status === 'waiting_user'
        ? 'Đang chờ Đại Ka'
        : `Đặt bước ${step.step}`;
    const disabledAttr = step.step === 5 && step.status === 'waiting_user' ? ' disabled' : '';
    stepActionBtn = `<button type="button" class="btn btn--sm" data-action="advance-intake-step" data-id="${safeId}" data-step="${step.step}"${disabledAttr}>${label}</button>`;
  }

  return (
    `<div class="${stepClass}" data-intake-step="${step.step}" data-step-status="${escapeSafeText(step.status)}">` +
    '<div class="intake-step-main">' +
    `<div><strong>Bước ${step.step}: ${escapeSafeText(step.title)}</strong> <span class="muted-text">(${escapeSafeText(step.actor)})</span></div>` +
    detailText +
    '</div>' +
    '<div class="action-group">' +
    formatStepStatusBadge(step.status) +
    stepActionBtn +
    '</div>' +
    '</div>'
  );
}

function formatCapabilitySummaryText(intake: IntakeRecordItem): string {
  const cap = intake.capability ?? null;
  if (cap === null) {
    return 'Chưa test';
  }
  const videoMode =
    cap.videoCapable === true
      ? 'Video-capable'
      : cap.videoCapable === false
        ? 'Image-only'
        : 'Chưa xác định';
  const videoPart = cap.video !== null ? cap.video : '—';
  return `Cookie: ${cap.cookie} · Video: ${videoPart} (${videoMode})`;
}

function formatMuseNameStatusText(intake: IntakeRecordItem): string {
  return intake.museNameStatus === 'manual_confirmed'
    ? 'Đã xác nhận đặt tên trong muse.ai (manual_confirmed)'
    : 'Chờ đặt tên thủ công trong muse.ai (pending)';
}

function renderActiveIntakeWizardHtml(
  intake: IntakeRecordItem,
  allocation: IntakeRouteAllocationSnapshot | null,
): string {
  const safeId = escapeSafeText(intake.id);
  const routeLabel = resolveRouteLabel(intake.route, allocation);
  const activeStepRecord =
    intake.steps.find((item) => item.step === intake.currentStep) ?? null;

  const waitingDetail =
    activeStepRecord?.detail !== null &&
    activeStepRecord?.detail !== undefined &&
    activeStepRecord.detail.trim().length > 0
      ? activeStepRecord.detail
      : 'Google/Meta hoặc Cookie Editor đang cần Đại Ka xác minh/thao tác trên Chrome profile.';

  const waitingBanner =
    (intake.gmail === null ||
      intake.gmail === undefined ||
      intake.gmail.status === 'confirmed') &&
    (intake.status === 'waiting_user' || intake.currentStep === 5)
      ? '<div class="banner banner--warn" data-banner="intake-waiting-user">' +
        `<strong>Bước ${intake.currentStep} — Chờ Đại Ka xác minh:</strong> ` +
        `<span>${escapeSafeText(waitingDetail)}</span> ` +
        `<button type="button" class="btn btn--primary btn--sm" data-action="resume-intake" data-id="${safeId}">Tiếp tục sau xác minh</button>` +
        '</div>'
      : '';

  const lastErrorBanner =
    intake.lastError !== null && intake.lastError !== undefined && intake.lastError.trim().length > 0
      ? `<div class="banner banner--error" data-banner="intake-last-error"><strong>Lỗi gần nhất:</strong> ${escapeSafeText(intake.lastError)}</div>`
      : '';

  const routeWarnBanner =
    intake.routeWarning !== null
      ? `<div class="banner banner--warn">${escapeSafeText(intake.routeWarning)}</div>`
      : '';

  const gmail = intake.gmail ?? null;
  const gmailPending = gmail !== null && gmail.status !== 'confirmed';
  const gmailPanelHtml = gmailPending
    ? '<div class="banner banner--warn" data-banner="intake-gmail-create">' +
      `<strong>Bước 1 gmail_create (${escapeSafeText(gmail.status)}):</strong> ` +
      `<span>${escapeSafeText(gmail.displayName)} · ${escapeSafeText(gmail.email)} — Station mở signup đúng profile/route/tz và chỉ điền không nhạy cảm; Đại Ka tự nhập SĐT/mã xác thực/mật khẩu/CAPTCHA trên VPS.</span> ` +
      `<button type="button" class="btn btn--primary btn--sm" data-action="run-gmail-create" data-id="${safeId}">Mở trang đăng ký Gmail</button> ` +
      `<button type="button" class="btn btn--sm" data-action="dry-run-gmail-create" data-id="${safeId}">Dry-run gmail_create</button>` +
      '</div>' +
      `<form class="form-stack" data-form="intake-gmail-confirm" data-id="${safeId}" novalidate>` +
      '<h4 class="panel-subtitle">Xác nhận Gmail đã tạo xong → nạp Vault & chuyển bước nạp nick Muse</h4>' +
      '<div class="form-grid-2">' +
      '<label class="form-field">' +
      '<span class="form-label">Email Gmail cuối cùng</span>' +
      `<input type="email" name="gmailEmail" class="input mono" autocomplete="off" value="${escapeSafeText(gmail.email)}" />` +
      '</label>' +
      '<label class="form-field">' +
      '<span class="form-label">Mật khẩu Gmail (write-only vào Vault)</span>' +
      '<input type="password" name="gmailPassword" class="input mono" autocomplete="new-password" value="" placeholder="Chỉ ghi Vault, không hiện lại" />' +
      '</label>' +
      '</div>' +
      '<div class="action-group">' +
      '<button type="submit" class="btn btn--primary btn--sm">Xác nhận Gmail đã tạo</button>' +
      '</div>' +
      '</form>'
    : '';

  const profileText =
    intake.profileDirectory !== null &&
    intake.profileDirectory !== undefined &&
    intake.profileDirectory.trim().length > 0
      ? intake.profileDirectory
      : 'Chưa cấp';
  const launcherText =
    intake.launcherPath !== null &&
    intake.launcherPath !== undefined &&
    intake.launcherPath.trim().length > 0
      ? intake.launcherPath
      : intake.route === 'direct'
        ? 'chrome_profile (LA Direct, không .bat)'
        : 'Chưa sinh';
  const accountIdText =
    intake.accountId !== null &&
    intake.accountId !== undefined &&
    intake.accountId.trim().length > 0
      ? intake.accountId
      : 'Chưa nạp pool';
  const capabilityText = formatCapabilitySummaryText(intake);
  const museNameStatusText = formatMuseNameStatusText(intake);
  const testedAtText =
    intake.capability?.testedAt !== undefined && intake.capability?.testedAt !== null
      ? ` · Tested: ${intake.capability.testedAt}`
      : '';

  const runtimeSummaryHtml =
    '<div class="intake-runtime-grid" data-panel="intake-runtime-meta">' +
    `<div class="intake-runtime-item"><span class="muted-text">Profile Chrome</span><strong class="mono">${escapeSafeText(profileText)}</strong></div>` +
    `<div class="intake-runtime-item"><span class="muted-text">Launcher</span><strong class="mono">${escapeSafeText(launcherText)}</strong></div>` +
    `<div class="intake-runtime-item"><span class="muted-text">Account ID</span><strong class="mono">${escapeSafeText(accountIdText)}</strong></div>` +
    `<div class="intake-runtime-item"><span class="muted-text">Capability</span><strong>${escapeSafeText(capabilityText + testedAtText)}</strong></div>` +
    `<div class="intake-runtime-item"><span class="muted-text">Tên muse.ai</span><strong>${escapeSafeText(museNameStatusText)}</strong></div>` +
    '</div>';

  const nameInputValue = intake.confirmedName ?? intake.proposedName;
  const museAppliedCheckedAttr = intake.museNameStatus === 'manual_confirmed' ? ' checked' : '';

  return (
    '<section class="panel" id="intake-wizard-detail">' +
    '<div class="panel-header">' +
    '<div>' +
    `<h3 class="panel-title">Wizard 7 bước: ${escapeSafeText(intake.stationLabel)}</h3>` +
    `<p class="panel-subtitle mono">ID: ${safeId} · Route: ${escapeSafeText(routeLabel)} · Ngày tạo: ${escapeSafeText(intake.createdDate)} · Bước ${intake.currentStep}/7</p>` +
    '</div>' +
    '<div class="action-group">' +
    formatIntakeStatusBadge(intake.status) +
    `<button type="button" class="btn btn--primary btn--sm" data-action="run-intake" data-id="${safeId}">Chạy nạp nick</button>` +
    `<button type="button" class="btn btn--sm" data-action="dry-run-intake" data-id="${safeId}">Test khung (dry-run)</button>` +
    `<button type="button" class="btn btn--sm" data-action="resume-intake" data-id="${safeId}">Tiếp tục sau xác minh</button>` +
    '</div>' +
    '</div>' +
    gmailPanelHtml +
    waitingBanner +
    lastErrorBanner +
    routeWarnBanner +
    runtimeSummaryHtml +
    '<div class="intake-checklist">' +
    intake.steps.map((step) => renderStepRowHtml(intake, step)).join('') +
    '</div>' +
    `<form class="form-stack" data-form="intake-confirm-name" data-id="${safeId}" novalidate>` +
    '<h4 class="panel-subtitle">Bước 7: Duyệt tên Gà Con & nhãn Station</h4>' +
    '<div class="form-grid-2">' +
    '<label class="form-field">' +
    '<span class="form-label">Tên Gà Con đề xuất / duyệt</span>' +
    `<input type="text" name="name" class="input" required value="${escapeSafeText(nameInputValue)}" placeholder="VD: Thập Nhất" />` +
    '</label>' +
    '<div class="form-field">' +
    '<span class="form-label">Nhãn Station chuẩn</span>' +
    `<div class="input mono">${escapeSafeText(intake.stationLabel)}</div>` +
    '</div>' +
    '</div>' +
    '<label class="checkbox-row">' +
    `<input type="checkbox" name="museNameApplied"${museAppliedCheckedAttr} />` +
    '<span>Tôi đã đặt tên này trực tiếp trong muse.ai (xác nhận thủ công)</span>' +
    '</label>' +
    '<div class="action-group">' +
    '<button type="submit" class="btn btn--primary btn--sm">Duyệt tên & Nhãn Station</button>' +
    '</div>' +
    '</form>' +
    '</section>'
  );
}

function renderIntakesTableHtml(
  intakes: readonly IntakeRecordItem[],
  selectedId: string | null,
  allocation: IntakeRouteAllocationSnapshot | null,
): string {
  if (intakes.length === 0) {
    return (
      '<p class="muted-text" data-state="intake-empty">' +
      'Chưa có phiên nạp nick nào trong storage/intake.json. Điền biểu mẫu phía trên để bắt đầu.' +
      '</p>'
    );
  }

  const rows = intakes
    .map((item) => {
      const safeId = escapeSafeText(item.id);
      const isSelected = item.id === selectedId;
      const routeLabel = resolveRouteLabel(item.route, allocation);
      const nameText = item.confirmedName ?? `${item.proposedName} (đề xuất)`;
      return (
        `<tr data-intake-row="${safeId}">` +
        '<td>' +
        `<div>${escapeSafeText(item.stationLabel)}</div>` +
        `<div class="table-subtext mono">${safeId}</div>` +
        '</td>' +
        `<td>${escapeSafeText(routeLabel)}</td>` +
        `<td>${escapeSafeText(nameText)}</td>` +
        `<td class="tabular-nums">Bước ${item.currentStep}/7</td>` +
        `<td>${formatIntakeStatusBadge(item.status)}</td>` +
        `<td class="mono">${escapeSafeText(item.createdDate)}</td>` +
        '<td>' +
        '<div class="action-group">' +
        `<button type="button" class="btn btn--sm" data-action="select-intake" data-id="${safeId}"${isSelected ? ' disabled' : ''}>${isSelected ? 'Đang xem' : 'Xem'}</button>` +
        `<button type="button" class="btn btn--sm btn--danger" data-action="delete-intake" data-id="${safeId}">Xóa</button>` +
        '</div>' +
        '</td>' +
        '</tr>'
      );
    })
    .join('');

  return (
    '<div class="table-wrap">' +
    '<table class="data-table" aria-label="Danh sách phiên nạp nick">' +
    '<thead><tr>' +
    '<th>Nhãn Station</th>' +
    '<th>Route</th>' +
    '<th>Tên Gà Con</th>' +
    '<th>Tiến độ</th>' +
    '<th>Trạng thái</th>' +
    '<th>Ngày tạo</th>' +
    '<th>Thao tác</th>' +
    '</tr></thead>' +
    `<tbody>${rows}</tbody>` +
    '</table>' +
    '</div>'
  );
}

/**
 * Renders the full `Thêm nick mới` (`#/intake`) screen: 1-nick/day safety reminder,
 * 4 Proton route counts & recommendation, write-only credential form, active 7-step
 * checklist with step 5 waiting_user banner, name confirmation, and persisted intake list.
 */
export function renderIntakePageHtml(state: IntakePageState): string {
  const errorBanner =
    state.errorMessage !== null
      ? `<div class="banner banner--error" data-banner="intake-error">${escapeSafeText(state.errorMessage)}</div>`
      : '';
  const noticeBanner =
    state.actionNotice !== null
      ? `<div class="banner banner--ok" data-banner="intake-notice">${escapeSafeText(state.actionNotice)}</div>`
      : '';

  const dailyBannerClass = state.dailyCreatedCount >= 1 ? 'banner--warn' : 'banner--info';
  const dailyDateLabel = state.todayDate.length > 0 ? state.todayDate : 'hôm nay';
  const dailyReminderBanner =
    `<div class="banner ${dailyBannerClass}" data-banner="intake-daily-limit">` +
    `<strong>Quy tắc 1 nick/ngày:</strong> ${escapeSafeText(state.dailyLimitReminder)} ` +
    `Ngày ${escapeSafeText(dailyDateLabel)} đã ghi nhận <strong class="tabular-nums">${formatInteger(state.dailyCreatedCount)}</strong> phiên intake.` +
    '</div>';

  const refreshLabel = state.refreshing ? 'Đang làm mới...' : 'Làm mới';
  const refreshDisabledAttr = state.refreshing ? ' disabled' : '';

  if (state.backendUnavailable) {
    return (
      errorBanner +
      '<section class="panel" id="intake-panel">' +
      '<div class="panel-header">' +
      '<h2 class="panel-title">Thêm nick mới</h2>' +
      '</div>' +
      '<div class="banner banner--warn" data-state="intake-backend-unavailable">' +
      'Endpoint Intake Wizard (/admin/api/intake) hiện chưa khả dụng trên máy chủ trạm.' +
      '</div>' +
      '</section>'
    );
  }

  const activeIntake =
    state.selectedIntakeId !== null
      ? (state.intakes.find((item) => item.id === state.selectedIntakeId) ?? state.intakes[0] ?? null)
      : (state.intakes[0] ?? null);

  const activeWizardHtml =
    activeIntake !== null ? renderActiveIntakeWizardHtml(activeIntake, state.routeAllocation) : '';

  return (
    errorBanner +
    noticeBanner +
    '<section class="panel" id="intake-panel">' +
    '<div class="panel-header">' +
    '<div>' +
    '<h2 class="panel-title">Thêm nick mới</h2>' +
    `<p class="panel-subtitle tabular-nums">Intake Wizard (Giai đoạn 2) · Tổng phiên: ${formatInteger(state.total)} · Tạo hôm nay: ${formatInteger(state.dailyCreatedCount)}</p>` +
    '</div>' +
    '<div class="action-group">' +
    `<button type="button" class="btn btn--sm" data-action="refresh-intake"${refreshDisabledAttr}>${refreshLabel}</button>` +
    '</div>' +
    '</div>' +
    dailyReminderBanner +
    renderIntakeStartFormHtml(state) +
    '</section>' +
    activeWizardHtml +
    '<section class="panel" id="intake-list-panel">' +
    '<div class="panel-header">' +
    '<h3 class="panel-title">Nhật ký Intake đã lưu (storage/intake.json)</h3>' +
    '</div>' +
    renderIntakesTableHtml(state.intakes, activeIntake?.id ?? null, state.routeAllocation) +
    '</section>'
  );
}

/**
 * Attaches delegated `click`, `change`, and `submit` listeners for the `Thêm nick mới` screen
 * and returns a cleanup function.
 */
export function bindIntakePageEvents(
  container: DelegatedEventRoot,
  handlers: IntakePageActionHandlers,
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
    if (action === 'refresh-intake') {
      void handlers.onRefresh();
      return;
    }
    if (action === 'select-intake') {
      const id = trigger.getAttribute('data-id');
      if (id !== null && id.trim().length > 0) {
        handlers.onSelectIntake(id);
      }
      return;
    }
    if (action === 'run-intake') {
      const id = trigger.getAttribute('data-id');
      if (id !== null && id.trim().length > 0) {
        void handlers.onRunIntake(id);
      }
      return;
    }
    if (action === 'dry-run-intake') {
      const id = trigger.getAttribute('data-id');
      if (id !== null && id.trim().length > 0) {
        void handlers.onDryRunIntake(id);
      }
      return;
    }
    if (action === 'resume-intake') {
      const id = trigger.getAttribute('data-id');
      if (id !== null && id.trim().length > 0) {
        void handlers.onResumeIntake(id);
      }
      return;
    }
    if (action === 'run-gmail-create' || action === 'dry-run-gmail-create') {
      const id = trigger.getAttribute('data-id');
      if (id !== null && id.trim().length > 0) {
        void handlers.onRunGmailCreate?.(id, action === 'dry-run-gmail-create');
      }
      return;
    }
    if (action === 'delete-intake') {
      const id = trigger.getAttribute('data-id');
      if (id !== null && id.trim().length > 0) {
        void handlers.onDeleteIntake(id);
      }
      return;
    }
    if (action === 'advance-intake-step') {
      const id = trigger.getAttribute('data-id');
      const stepRaw = trigger.getAttribute('data-step');
      const step = stepRaw !== null ? Number.parseInt(stepRaw, 10) : Number.NaN;
      if (id !== null && id.trim().length > 0 && Number.isInteger(step) && step >= 1 && step <= 7) {
        void handlers.onAdvanceStep(id, step);
      }
    }
  };

  const onChange = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    if (rawTarget.getAttribute('data-action') === 'intake-route-select') {
      const rawValue = typeof rawTarget.value === 'string' ? rawTarget.value : '';
      if (isProtonRouteId(rawValue)) {
        handlers.onChangeRoute(rawValue);
      }
    }
  };

  const onSubmit = (event: Event): void => {
    const rawTarget: unknown = event.target;
    if (!isDelegatedControl(rawTarget)) {
      return;
    }
    const formType = rawTarget.getAttribute('data-form');
    if (formType === 'intake-start') {
      event.preventDefault();
      const rawRoute = readFormField(rawTarget, 'select[name="route"]', 'vancouver');
      const route: IntakeProtonRouteId = isProtonRouteId(rawRoute) ? rawRoute : 'vancouver';
      void handlers.onStartIntake({
        email: readFormField(rawTarget, 'input[name="email"]'),
        password: readFormField(rawTarget, 'input[name="password"]'),
        route,
      });
      return;
    }
    if (formType === 'intake-start-gmail') {
      event.preventDefault();
      const rawRoute = readFormField(rawTarget, 'select[name="gmailRoute"]', 'vancouver');
      const route: IntakeProtonRouteId = isProtonRouteId(rawRoute) ? rawRoute : 'vancouver';
      void handlers.onStartGmailIntake?.({
        displayName: readFormField(rawTarget, 'input[name="displayName"]'),
        username: readFormField(rawTarget, 'input[name="username"]'),
        birthDate: readFormField(rawTarget, 'input[name="birthDate"]'),
        route,
      });
      return;
    }
    if (formType === 'intake-gmail-confirm') {
      event.preventDefault();
      const id = rawTarget.getAttribute('data-id');
      if (id !== null && id.trim().length > 0) {
        void handlers.onConfirmGmail?.(
          id,
          readFormField(rawTarget, 'input[name="gmailEmail"]'),
          readFormField(rawTarget, 'input[name="gmailPassword"]'),
        );
      }
      return;
    }
    if (formType === 'intake-confirm-name') {
      event.preventDefault();
      const id = rawTarget.getAttribute('data-id');
      if (id !== null && id.trim().length > 0) {
        void handlers.onConfirmName(
          id,
          readFormField(rawTarget, 'input[name="name"]'),
          readFormCheckbox(rawTarget, 'input[name="museNameApplied"]'),
        );
      }
    }
  };

  container.addEventListener('click', onClick);
  container.addEventListener('change', onChange);
  container.addEventListener('submit', onSubmit);

  return () => {
    container.removeEventListener('click', onClick);
    container.removeEventListener('change', onChange);
    container.removeEventListener('submit', onSubmit);
  };
}
