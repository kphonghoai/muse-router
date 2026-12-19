import path from 'node:path';

import { validationError } from '../errors/station-error.ts';
import type { StationLogger } from '../logger.ts';
import { checkSocks5Health } from '../proxy/socks5-client.ts';
import type {
  HandsTransport,
  ProxyHealthCheckFn,
  UiaElementInfo,
} from '../relogin/hands-gui-driver.ts';

/** Google account signup page opened for the Intake `gmail_create` step. */
export const GMAIL_SIGNUP_URL = 'https://accounts.google.com/signup';

/** Fields the operator must always enter personally on the VPS screen. */
export const GMAIL_MANUAL_FIELDS = [
  'password',
  'phone',
  'verification_code',
  'captcha',
] as const;

const SENSITIVE_INPUT_KEYS = [
  'password',
  'phone',
  'phoneNumber',
  'otp',
  'code',
  'verificationCode',
  'captcha',
] as const;

const DEFAULT_CHROME_EXE =
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

/** Non-sensitive input collected in Station before opening Google signup. */
export interface GmailCreateInput {
  readonly displayName: string;
  readonly username: string;
  readonly birthDate: string | null;
}

/** Lifecycle of the `gmail_create` step inside an intake record. */
export type GmailCreateStatus = 'pending' | 'waiting_user' | 'confirmed';

/**
 * Secret-free persisted `gmail_create` state. Password, phone number, OTP and
 * CAPTCHA answers are NEVER accepted, stored, or logged by this module.
 */
export interface GmailCreateRecord {
  readonly displayName: string;
  readonly username: string;
  readonly email: string;
  readonly birthDate: string | null;
  readonly status: GmailCreateStatus;
  readonly openedAt: string | null;
  readonly confirmedAt: string | null;
}

/** Execution plan for the `gmail_create` step (also the dry-run payload). */
export interface GmailCreatePlan {
  readonly stepKey: 'gmail_create';
  readonly url: string;
  readonly email: string;
  readonly route: string;
  readonly routeLabel: string;
  readonly mode: 'chrome_profile' | 'launcher';
  readonly proxyUrl: string | null;
  readonly timezone: string;
  readonly profileDirectory: string;
  readonly debugPort: number;
  readonly launcherPath: string | null;
  readonly autofillFields: string[];
  readonly manualFields: readonly string[];
  readonly instructions: string;
}

/** Context handed to a {@link GmailCreateDriver} for one signup opening. */
export interface GmailCreateDriverContext {
  readonly jobId: string;
  readonly gmail: GmailCreateInput;
  readonly plan: GmailCreatePlan;
  readonly chromeExecutable?: string;
}

/** Result of opening Google signup and autofilling non-sensitive fields. */
export interface GmailCreateDriverResult {
  readonly opened: boolean;
  readonly autofilledFields: string[];
  readonly detail: string;
}

/**
 * Opens Google signup in the allocated Chrome profile/route and autofills
 * only non-sensitive fields, then stops for the operator. Implementations
 * must never enter or bypass password, phone, verification code, or CAPTCHA.
 */
export interface GmailCreateDriver {
  openSignup(ctx: GmailCreateDriverContext): Promise<GmailCreateDriverResult>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateBirthDate(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  if (typeof raw !== 'string') {
    throw validationError('Field "birthDate" must be a YYYY-MM-DD string or null', {
      param: 'birthDate',
    });
  }
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (match === null) {
    throw validationError('Field "birthDate" must use format YYYY-MM-DD', {
      param: 'birthDate',
    });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw validationError('Field "birthDate" is not a real calendar date', {
      param: 'birthDate',
    });
  }
  const now = new Date();
  let age = now.getUTCFullYear() - year;
  const monthDelta = now.getUTCMonth() - (month - 1);
  if (monthDelta < 0 || (monthDelta === 0 && now.getUTCDate() < day)) {
    age -= 1;
  }
  if (age < 13 || age > 120) {
    throw validationError('Field "birthDate" must give an age between 13 and 120', {
      param: 'birthDate',
    });
  }
  return trimmed;
}

/**
 * Validates the non-sensitive `gmail_create` input. Any non-empty sensitive
 * field (password/phone/OTP/CAPTCHA) is rejected outright so secrets can
 * never reach storage or logs through this step.
 */
export function validateGmailCreateInput(body: unknown): GmailCreateInput {
  if (!isPlainRecord(body)) {
    throw validationError('Request body must be a JSON object');
  }
  for (const key of SENSITIVE_INPUT_KEYS) {
    const value = body[key];
    if (value !== undefined && value !== null && value !== '') {
      throw validationError(
        `Field "${key}" must not be sent to Station; enter it personally on the VPS screen`,
        { param: key },
      );
    }
  }

  const rawDisplayName = body['displayName'];
  if (typeof rawDisplayName !== 'string' || rawDisplayName.trim().length === 0) {
    throw validationError('Field "displayName" is required and must be a non-empty string', {
      param: 'displayName',
    });
  }
  const displayName = rawDisplayName.trim().replace(/\s+/g, ' ');
  if (displayName.length > 80) {
    throw validationError('Field "displayName" must be at most 80 characters', {
      param: 'displayName',
    });
  }

  const rawUsername = body['username'];
  if (typeof rawUsername !== 'string' || rawUsername.trim().length === 0) {
    throw validationError('Field "username" is required and must be a non-empty string', {
      param: 'username',
    });
  }
  let username = rawUsername.trim().toLowerCase();
  if (username.endsWith('@gmail.com')) {
    username = username.slice(0, -'@gmail.com'.length);
  }
  if (
    !/^[a-z0-9.]{6,30}$/.test(username) ||
    username.startsWith('.') ||
    username.endsWith('.') ||
    username.includes('..')
  ) {
    throw validationError(
      'Field "username" must be 6-30 chars of a-z, 0-9, dot; no leading/trailing/double dot',
      { param: 'username' },
    );
  }

  return {
    displayName,
    username,
    birthDate: validateBirthDate(body['birthDate']),
  };
}

/** Splits a display name into Google signup first/last name parts. */
export function splitDisplayName(displayName: string): {
  readonly firstName: string;
  readonly lastName: string;
} {
  const parts = displayName.trim().split(/\s+/).filter((part) => part.length > 0);
  return {
    firstName: parts[0] ?? '',
    lastName: parts.slice(1).join(' '),
  };
}

/** Builds the initial persisted `gmail_create` record (status `pending`). */
export function buildGmailCreateRecord(input: GmailCreateInput): GmailCreateRecord {
  return {
    displayName: input.displayName,
    username: input.username,
    email: `${input.username}@gmail.com`,
    birthDate: input.birthDate,
    status: 'pending',
    openedAt: null,
    confirmedAt: null,
  };
}

/** Builds the `gmail_create` execution/dry-run plan for an allocated profile. */
export function buildGmailCreatePlan(input: {
  readonly gmail: GmailCreateInput | GmailCreateRecord;
  readonly route: string;
  readonly routeLabel: string;
  readonly mode: 'chrome_profile' | 'launcher';
  readonly proxyUrl: string | null;
  readonly timezone: string;
  readonly profileDirectory: string;
  readonly debugPort: number;
  readonly launcherPath: string | null;
}): GmailCreatePlan {
  const autofillFields = ['first_name', 'last_name', 'username'];
  if (input.gmail.birthDate !== null) {
    autofillFields.push('birth_date');
  }
  return {
    stepKey: 'gmail_create',
    url: GMAIL_SIGNUP_URL,
    email: `${input.gmail.username}@gmail.com`,
    route: input.route,
    routeLabel: input.routeLabel,
    mode: input.mode,
    proxyUrl: input.proxyUrl,
    timezone: input.timezone,
    profileDirectory: input.profileDirectory,
    debugPort: input.debugPort,
    launcherPath: input.launcherPath,
    autofillFields,
    manualFields: [...GMAIL_MANUAL_FIELDS],
    instructions:
      `Mở ${GMAIL_SIGNUP_URL} trong ${input.profileDirectory} (route ${input.routeLabel}, ` +
      `tz ${input.timezone}), chỉ điền phần không nhạy cảm (${autofillFields.join(', ')}), ` +
      'rồi DỪNG chờ Đại Ka tự nhập SĐT/mã xác thực/mật khẩu/CAPTCHA trên màn hình VPS. ' +
      'Không bypass CAPTCHA/xác thực, không thuê SIM, không tạo hàng loạt (1 nick/lần).',
  };
}

const SENSITIVE_FIELD_PATTERN =
  /password|mật khẩu|phone|điện thoại|verification|mã xác|captcha|otp|recovery/i;

interface AutofillTarget {
  readonly field: string;
  readonly pattern: RegExp;
  readonly value: string;
}

function buildAutofillTargets(gmail: GmailCreateInput): AutofillTarget[] {
  const { firstName, lastName } = splitDisplayName(gmail.displayName);
  const targets: AutofillTarget[] = [
    { field: 'first_name', pattern: /first\s*name|tên(?!\s*người dùng)/i, value: firstName },
  ];
  if (lastName.length > 0) {
    targets.push({ field: 'last_name', pattern: /last\s*name|surname|^họ/i, value: lastName });
  }
  targets.push({
    field: 'username',
    pattern: /username|tên người dùng|create.*gmail|địa chỉ gmail/i,
    value: gmail.username,
  });
  if (gmail.birthDate !== null) {
    const [year, month, day] = gmail.birthDate.split('-');
    targets.push(
      { field: 'birth_month', pattern: /month|tháng/i, value: String(Number(month)) },
      { field: 'birth_day', pattern: /^day$|ngày/i, value: String(Number(day)) },
      { field: 'birth_year', pattern: /year|năm/i, value: year ?? '' },
    );
  }
  return targets.filter((target) => target.value.length > 0);
}

/**
 * Pure builder for the Hands autofill sequence: clicks and types only into
 * Edit fields whose labels match non-sensitive targets. Sensitive-labelled
 * fields are always skipped and no Next/Submit button is ever clicked, so
 * the flow stops before password/phone/verification/CAPTCHA.
 */
export function buildGmailAutofillSeq(
  elements: readonly UiaElementInfo[],
  gmail: GmailCreateInput,
  activeTitle: string,
): { readonly seq: Array<Record<string, unknown>>; readonly autofilledFields: string[] } {
  const seq: Array<Record<string, unknown>> = [];
  const autofilledFields: string[] = [];
  const usedElements = new Set<UiaElementInfo>();

  for (const target of buildAutofillTargets(gmail)) {
    const element = elements.find(
      (el) =>
        el.controlType === 'Edit' &&
        !usedElements.has(el) &&
        !SENSITIVE_FIELD_PATTERN.test(el.name) &&
        target.pattern.test(el.name),
    );
    if (element === undefined) {
      continue;
    }
    usedElements.add(element);
    if (seq.length === 0) {
      seq.push({ activate: activeTitle });
    }
    seq.push(
      { click: [element.centerX, element.centerY], hold_ms: 250 },
      { key: '^a', expect_title: activeTitle },
      { type: target.value, key_delay_ms: 25, expect_title: activeTitle },
    );
    autofilledFields.push(target.field);
  }

  return { seq, autofilledFields };
}

function escapeAhkLiteral(value: string): string {
  return value.replace(/"/g, '""');
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Construction options accepted by {@link HandsGmailCreateDriver}. */
export interface HandsGmailCreateDriverOptions {
  readonly handsTransport: HandsTransport;
  readonly checkProxyHealth?: ProxyHealthCheckFn;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly logger?: StationLogger;
}

/**
 * HandsDaemon-backed {@link GmailCreateDriver}: fail-closed proxy check,
 * launch of the allocated Chrome profile/launcher (route proxy + timezone),
 * navigation to Google signup, best-effort non-sensitive autofill, then a
 * hard stop — the operator personally enters phone/code/password/CAPTCHA.
 */
export class HandsGmailCreateDriver implements GmailCreateDriver {
  private readonly handsTransport: HandsTransport;
  private readonly checkProxyHealth: ProxyHealthCheckFn;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: StationLogger | undefined;
  private cmdSeq = 0;

  constructor(options: HandsGmailCreateDriverOptions) {
    this.handsTransport = options.handsTransport;
    this.checkProxyHealth =
      options.checkProxyHealth ??
      (async (proxyUrl, timeoutMs) => {
        const res = await checkSocks5Health(proxyUrl, timeoutMs);
        return res.healthy;
      });
    this.sleep = options.sleep ?? defaultSleep;
    this.logger = options.logger;
  }

  private nextCmdId(jobId: string, suffix: string): string {
    this.cmdSeq += 1;
    return `${jobId}-gmail-${suffix}-${this.cmdSeq}`;
  }

  /** Opens Google signup and autofills non-sensitive fields, then stops. */
  async openSignup(ctx: GmailCreateDriverContext): Promise<GmailCreateDriverResult> {
    const { jobId, gmail, plan } = ctx;

    if (plan.proxyUrl !== null && plan.proxyUrl.startsWith('socks5://')) {
      const proxyHealthy = await this.checkProxyHealth(plan.proxyUrl, 3_000);
      if (!proxyHealthy) {
        throw new Error(
          `Proxy route ${plan.route} (${plan.proxyUrl}) không phản hồi; từ chối mở trang đăng ký Gmail để bảo vệ IP.`,
        );
      }
    }

    const alive = await this.handsTransport.checkAlive();
    if (!alive.alive) {
      throw new Error(alive.reason ?? 'HandsDaemon không khả dụng trong phiên GUI.');
    }

    const chromeExecutable = ctx.chromeExecutable ?? DEFAULT_CHROME_EXE;
    const launchAhk =
      plan.mode === 'launcher' && plan.launcherPath !== null
        ? `Run('"${escapeAhkLiteral(plan.launcherPath)}"', "${escapeAhkLiteral(path.dirname(plan.launcherPath))}")\nSleep(1000)\n`
        : `Run('"${escapeAhkLiteral(chromeExecutable)}" --profile-directory="${escapeAhkLiteral(plan.profileDirectory)}" "${GMAIL_SIGNUP_URL}"')\nSleep(1000)\n`;

    await this.handsTransport.runCommand(this.nextCmdId(jobId, 'launch'), {
      ahk: launchAhk,
      timeout_s: 20,
    });
    await this.sleep(4_000);

    const probe = await this.handsTransport.runCommand(this.nextCmdId(jobId, 'probe'), {
      seq: [
        { uia_query: { title_match: 'Google', exclude_title: 'Muse Station', max_items: 300 } },
      ],
      timeout_s: 30,
    });
    let activeTitle = probe.windowTitle ?? 'Google Chrome';
    let elements = probe.uiaElements;

    if (!/google|create|tạo/i.test(activeTitle)) {
      await this.handsTransport.runCommand(this.nextCmdId(jobId, 'goto'), {
        seq: [
          { activate: activeTitle },
          { key: '^l', expect_title: activeTitle },
          { type: GMAIL_SIGNUP_URL, key_delay_ms: 15, expect_title: activeTitle },
          { key: '{Enter}', expect_title: activeTitle },
          { wait_ms: 4_500 },
        ],
        timeout_s: 45,
      });
      const afterNav = await this.handsTransport.runCommand(this.nextCmdId(jobId, 'probe2'), {
        seq: [
          {
            uia_query: { title_match: 'Google', exclude_title: 'Muse Station', max_items: 300 },
          },
        ],
        timeout_s: 30,
      });
      activeTitle = afterNav.windowTitle ?? activeTitle;
      elements = afterNav.uiaElements;
    }

    const { seq, autofilledFields } = buildGmailAutofillSeq(elements, gmail, activeTitle);
    if (seq.length > 0) {
      await this.handsTransport.runCommand(this.nextCmdId(jobId, 'autofill'), {
        seq,
        timeout_s: 45,
      });
    }

    this.logger?.info('Gmail signup opened; waiting for operator sensitive fields', {
      jobId,
      profileDirectory: plan.profileDirectory,
      route: plan.route,
      autofilledFields,
    });

    return {
      opened: true,
      autofilledFields,
      detail:
        `Đã mở ${GMAIL_SIGNUP_URL} trong ${plan.profileDirectory} (route ${plan.routeLabel}, tz ${plan.timezone})` +
        (autofilledFields.length > 0
          ? `, đã điền không nhạy cảm: ${autofilledFields.join(', ')}.`
          : ', chưa khớp ô điền tự động (điền tay phần tên/username).') +
        ' DỪNG chờ Đại Ka tự nhập SĐT/mã xác thực/mật khẩu/CAPTCHA trên màn hình VPS, ' +
        'xong bấm "Xác nhận Gmail đã tạo". Station không lưu SĐT/OTP/mật khẩu ở bước này.',
    };
  }
}
