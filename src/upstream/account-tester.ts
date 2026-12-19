import { performance } from 'node:perf_hooks';

import {
  DEFAULT_VIDEO_TEST_POLL_INTERVAL_MS,
  DEFAULT_VIDEO_TEST_TIMEOUT_MS,
} from '../config.ts';
import {
  type StationErrorCode,
  isStationError,
  validationError,
} from '../errors/station-error.ts';
import { REDACTED_VALUE, SecretRedactor, type StationLogger } from '../logger.ts';
import type { AccountPool, Clock } from '../pool/account-pool.ts';
import { extractCookieSecretValues, maskAccount } from '../pool/cookie-parser.ts';
import {
  type AccountCookies,
  type AccountRecord,
  type MaskedAccountRecord,
} from '../pool/types.ts';
import { EgressRouter } from '../proxy/egress-router.ts';
import type { KeepAlivePingResult } from '../scheduler/session-pinger.ts';
import type {
  TestLogClassification,
  TestLogEntry,
  TestLogRoute,
  TestLogStore,
} from '../storage/test-log-store.ts';
import type { MuseSessionPingDetailedResult } from './muse-upstream-client.ts';
import {
  MODEL_MUSE_VIDEO,
  type UpstreamClient,
  type UpstreamVideoJob,
  type UpstreamVideoJobStatus,
} from './upstream-client.ts';

/** Default diagnostic video duration in seconds when `durationSec` is omitted. */
export const DEFAULT_DIAGNOSTIC_DURATION_SEC = 3;

/** Minimum allowed diagnostic video duration in seconds. */
export const MIN_DIAGNOSTIC_DURATION_SEC = 3;

/** Maximum allowed diagnostic video duration in seconds. */
export const MAX_DIAGNOSTIC_DURATION_SEC = 10;

/** Minimal diagnostic prompt submitted during `kind: "video"` account tests. */
export const DIAGNOSTIC_VIDEO_PROMPT =
  'A calm ocean wave gently rolling onto a sunlit beach, short diagnostic test clip.';

/** Normative Vietnamese guidance persisted when a video test auto-disables an account due to `region_blocked`. */
export const REGION_BLOCKED_VIDEO_GUIDANCE =
  'Tài khoản đã tự động tắt do bị chặn khu vực (region_blocked). Vui lòng gắn proxy phù hợp (ví dụ proxy US) và bật lại tài khoản.';

const REGION_BLOCKED_COOKIE_GUIDANCE =
  'Cookie còn sống nhưng IP hiện tại bị chặn khu vực (region_blocked). Vui lòng gắn proxy phù hợp (ví dụ proxy US) cho tài khoản này.';

const SESSION_EXPIRED_GUIDANCE =
  'Phiên đăng nhập (cookie) đã hết hạn. Vui lòng nhập lại cookie mới cho tài khoản này.';

const VM_UNREACHABLE_AFTER_WAKE_GUIDANCE =
  'Cookie còn hợp lệ nhưng microVM đang ngủ không thể đánh thức sau 1 lần thử lại (vm_unreachable_after_wake). Vui lòng thử lại sau hoặc mở muse.ai bằng trình duyệt để đánh thức VM.';

const GENERIC_COOKIE_FAILURE_GUIDANCE =
  'Kiểm tra kết nối mạng hoặc cấu hình proxy của tài khoản và thử lại.';

const GENERIC_VIDEO_FAILURE_GUIDANCE =
  'Test video thất bại. Vui lòng kiểm tra trạng thái tài khoản, proxy hoặc thử lại sau.';

const POLICY_BLOCK_GUIDANCE =
  'Yêu cầu bị từ chối bởi chính sách nội dung upstream (upstream_policy_block). Vui lòng thử lại hoặc kiểm tra trạng thái tài khoản.';

const NO_MEDIA_GUIDANCE =
  'Upstream không trả về tệp video đầu ra (agent_no_media). Vui lòng thử lại sau.';

const INTEGRITY_CHECK_GUIDANCE =
  'Upstream yêu cầu xác minh tính toàn vẹn (upstream_integrity_check_failed). Vui lòng thử lại hoặc đổi proxy cho tài khoản.';

const CREDITS_GUIDANCE =
  'Tài khoản không đủ tín dụng (insufficient_credits). Vui lòng kiểm tra số dư của tài khoản.';

const RATE_LIMIT_GUIDANCE =
  'Tài khoản đang bị giới hạn tần suất (rate_limited). Vui lòng đợi một lát rồi thử lại.';

const TIMEOUT_GUIDANCE =
  'Quá thời gian chờ tạo video thử nghiệm. Vui lòng kiểm tra trạng thái tài khoản hoặc thử lại sau.';

const CANCELLED_GUIDANCE =
  'Tác vụ tạo video thử nghiệm đã bị hủy từ phía upstream. Vui lòng thử lại.';

const INTERNAL_ERROR_GUIDANCE =
  'Đã xảy ra lỗi nội bộ không mong đợi khi chạy kiểm tra tài khoản. Vui lòng kiểm tra nhật ký và thử lại.';

/** Supported per-account diagnostic test types. */
export type AccountTestKind = 'cookie' | 'video';

/** Input payload accepted by {@link AccountTester.runTest}. */
export interface RunAccountTestInput {
  readonly kind: AccountTestKind;
  readonly durationSec?: number;
}

/** Result payload returned by {@link AccountTester.runTest}. */
export interface RunAccountTestResult {
  readonly account: MaskedAccountRecord;
  readonly testLog: TestLogEntry;
  readonly autoDisabled: boolean;
}

/** Injectable async sleep helper for deterministic diagnostic polling tests. */
export type AccountTesterSleep = (ms: number) => Promise<void>;

/** Construction options accepted by {@link AccountTester}. */
export interface AccountTesterOptions {
  readonly accountPool: AccountPool;
  readonly upstreamClient: UpstreamClient;
  readonly testLogStore: TestLogStore;
  readonly egressRouter?: EgressRouter;
  readonly videoTestPollIntervalMs?: number;
  readonly videoTestTimeoutMs?: number;
  readonly logger?: StationLogger;
  readonly redactor?: SecretRedactor;
  readonly clock?: Clock;
  readonly nowMs?: () => number;
  readonly sleep?: AccountTesterSleep;
}

interface DetailedPingCapableClient extends UpstreamClient {
  pingSessionDetailed(account: AccountRecord): Promise<MuseSessionPingDetailedResult>;
}

function isDetailedPingCapable(client: UpstreamClient): client is DetailedPingCapableClient {
  return (
    'pingSessionDetailed' in client &&
    typeof client.pingSessionDetailed === 'function'
  );
}

function validatePositiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
  return value;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubDiagnosticText(
  rawMessage: string,
  redactor: SecretRedactor,
  cookies: AccountCookies,
): string {
  let scrubbed = redactor.redactString(rawMessage);
  const secrets = extractCookieSecretValues(cookies).sort(
    (left, right) => right.length - left.length,
  );

  for (const secret of secrets) {
    scrubbed = scrubbed.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED_VALUE);
  }
  return scrubbed;
}

function isTerminalVideoStatus(status: UpstreamVideoJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function extractVideoJobErrorMessage(job: UpstreamVideoJob): string | undefined {
  if (
    'errorMessage' in job &&
    typeof job.errorMessage === 'string' &&
    job.errorMessage.trim().length > 0
  ) {
    return job.errorMessage;
  }
  return undefined;
}

function hasVideoJobMediaOutput(job: UpstreamVideoJob): boolean {
  if (typeof job.videoUrl === 'string' && job.videoUrl.trim().length > 0) {
    return true;
  }
  if ('output' in job && typeof job.output === 'object' && job.output !== null) {
    const output = job.output;
    if (
      'videoUrl' in output &&
      typeof output.videoUrl === 'string' &&
      output.videoUrl.trim().length > 0
    ) {
      return true;
    }
    if (
      'fileRef' in output &&
      typeof output.fileRef === 'string' &&
      output.fileRef.trim().length > 0
    ) {
      return true;
    }
    if ('urls' in output && Array.isArray(output.urls) && output.urls.length > 0) {
      return true;
    }
  }
  return false;
}

function getVietnameseVideoFailureGuidance(code: StationErrorCode | undefined): string {
  switch (code) {
    case 'upstream_policy_block':
      return POLICY_BLOCK_GUIDANCE;
    case 'agent_no_media':
      return NO_MEDIA_GUIDANCE;
    case 'upstream_integrity_check_failed':
      return INTEGRITY_CHECK_GUIDANCE;
    case 'insufficient_credits':
      return CREDITS_GUIDANCE;
    case 'rate_limited':
      return RATE_LIMIT_GUIDANCE;
    case 'vm_suspended':
    case 'vm_unreachable_after_wake':
      return VM_UNREACHABLE_AFTER_WAKE_GUIDANCE;
    default:
      return GENERIC_VIDEO_FAILURE_GUIDANCE;
  }
}

/**
 * Validates and clamps a diagnostic video duration to the allowed integer range `3..10` seconds
 * (defaulting to `3` when omitted). Rejects non-number or non-finite values with HTTP `422`.
 */
export function clampDiagnosticDurationSec(durationSec?: number): number {
  if (durationSec === undefined) {
    return DEFAULT_DIAGNOSTIC_DURATION_SEC;
  }
  if (typeof durationSec !== 'number' || !Number.isFinite(durationSec)) {
    throw validationError('Field "durationSec" must be a finite number', {
      param: 'durationSec',
    });
  }
  const rounded = Math.round(durationSec);
  return Math.min(MAX_DIAGNOSTIC_DURATION_SEC, Math.max(MIN_DIAGNOSTIC_DURATION_SEC, rounded));
}

/**
 * Per-account diagnostic test service executing `cookie` pings and `video` generation polls
 * strictly through each target account's configured route (`direct` or assigned proxy),
 * persisting redacted {@link TestLogEntry} records in `storage/test-logs.json`, and enforcing
 * the product-critical `region_blocked` auto-disable rule on video diagnostics.
 */
export class AccountTester {
  private readonly accountPool: AccountPool;
  private readonly upstreamClient: UpstreamClient;
  private readonly testLogStore: TestLogStore;
  private readonly egressRouter: EgressRouter;
  private readonly videoTestPollIntervalMs: number;
  private readonly videoTestTimeoutMs: number;
  private readonly logger: StationLogger | undefined;
  private readonly redactor: SecretRedactor;
  private readonly clock: Clock;
  private readonly nowMs: () => number;
  private readonly sleep: AccountTesterSleep;

  constructor(options: AccountTesterOptions) {
    this.accountPool = options.accountPool;
    this.upstreamClient = options.upstreamClient;
    this.testLogStore = options.testLogStore;
    this.videoTestPollIntervalMs = validatePositiveInt(
      'videoTestPollIntervalMs',
      options.videoTestPollIntervalMs ?? DEFAULT_VIDEO_TEST_POLL_INTERVAL_MS,
    );
    this.videoTestTimeoutMs = validatePositiveInt(
      'videoTestTimeoutMs',
      options.videoTestTimeoutMs ?? DEFAULT_VIDEO_TEST_TIMEOUT_MS,
    );
    this.logger = options.logger;
    this.redactor = options.redactor ?? options.logger?.redactor ?? new SecretRedactor();
    this.egressRouter =
      options.egressRouter ??
      new EgressRouter({
        redactor: this.redactor,
        logger: options.logger,
      });
    const injectedClock = options.clock;
    this.clock = injectedClock ?? (() => new Date());
    this.nowMs =
      options.nowMs ??
      (injectedClock !== undefined ? () => injectedClock().getTime() : () => performance.now());
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * Executes a `cookie` or `video` diagnostic test for the specified account ID (even if the
   * account is currently disabled). Returns `null` if no account exists with `accountId`.
   */
  async runTest(
    accountId: string,
    input: RunAccountTestInput,
  ): Promise<RunAccountTestResult | null> {
    const account = await this.accountPool.getAccountInternal(accountId);
    if (account === null) {
      return null;
    }

    if (input.kind !== 'cookie' && input.kind !== 'video') {
      throw validationError('Field "kind" must be either "cookie" or "video"', {
        param: 'kind',
      });
    }

    if (input.durationSec !== undefined) {
      clampDiagnosticDurationSec(input.durationSec);
    }

    if (input.kind === 'cookie') {
      return this.runCookieTest(account);
    }

    const clampedDurationSec = clampDiagnosticDurationSec(input.durationSec);
    return this.runVideoTest(account, clampedDurationSec);
  }

  private async runCookieTest(account: AccountRecord): Promise<RunAccountTestResult> {
    const resolvedEgress = this.egressRouter.resolveRoute(account);
    const route: TestLogRoute = resolvedEgress.mode === 'direct' ? 'direct' : 'proxy';
    const proxyId = route === 'proxy' ? resolvedEgress.proxyId : null;
    const startMs = this.nowMs();

    let classification: TestLogClassification;
    let message: string;
    let guidance: string | null;
    let keepAliveStatus: 'ok' | 'session_expired' | 'error';
    let keepAliveError: string | undefined;

    try {
      let pingStatus: KeepAlivePingResult['status'];
      let pingMessage: string | undefined;
      let regionBlocked = false;
      let vmUnreachableAfterWake = false;

      if (isDetailedPingCapable(this.upstreamClient)) {
        const detailed = await this.upstreamClient.pingSessionDetailed(account);
        pingStatus = detailed.status;
        pingMessage = detailed.message;
        regionBlocked = detailed.regionBlocked === true;
        vmUnreachableAfterWake = detailed.vmUnreachableAfterWake === true;
      } else {
        const basic = await this.upstreamClient.pingSession(account);
        pingStatus = basic.status;
        pingMessage = basic.message;
      }

      if (pingStatus === 'ok' && regionBlocked) {
        classification = 'region_blocked';
        message = 'Cookie còn sống nhưng bị chặn khu vực (region_blocked)';
        guidance = REGION_BLOCKED_COOKIE_GUIDANCE;
        keepAliveStatus = 'ok';
      } else if (pingStatus === 'ok') {
        classification = 'ok';
        message =
          route === 'proxy'
            ? 'Cookie hoạt động bình thường qua proxy'
            : 'Cookie hoạt động bình thường';
        guidance = null;
        keepAliveStatus = 'ok';
      } else if (pingStatus === 'session_expired') {
        classification = 'session_expired';
        message = scrubDiagnosticText(
          pingMessage ?? 'Upstream account session expired',
          this.redactor,
          account.cookies,
        );
        guidance = SESSION_EXPIRED_GUIDANCE;
        keepAliveStatus = 'session_expired';
        keepAliveError = message;
      } else if (regionBlocked) {
        classification = 'region_blocked';
        message = scrubDiagnosticText(
          pingMessage ?? 'Session ping blocked in current region (region_blocked)',
          this.redactor,
          account.cookies,
        );
        guidance = REGION_BLOCKED_COOKIE_GUIDANCE;
        keepAliveStatus = 'error';
        keepAliveError = message;
      } else if (vmUnreachableAfterWake) {
        classification = 'failed';
        message = scrubDiagnosticText(
          pingMessage ?? 'Upstream microVM remained unreachable after wake (vm_unreachable_after_wake)',
          this.redactor,
          account.cookies,
        );
        guidance = VM_UNREACHABLE_AFTER_WAKE_GUIDANCE;
        keepAliveStatus = 'error';
        keepAliveError = message;
      } else {
        classification = 'failed';
        message = scrubDiagnosticText(
          pingMessage ?? 'Cookie diagnostic ping failed',
          this.redactor,
          account.cookies,
        );
        guidance = GENERIC_COOKIE_FAILURE_GUIDANCE;
        keepAliveStatus = 'error';
        keepAliveError = message;
      }
    } catch (error: unknown) {
      if (isStationError(error)) {
        const scrubbed = scrubDiagnosticText(error.message, this.redactor, account.cookies);
        if (error.errorCode === 'session_expired') {
          classification = 'session_expired';
          message = scrubbed;
          guidance = SESSION_EXPIRED_GUIDANCE;
          keepAliveStatus = 'session_expired';
          keepAliveError = scrubbed;
        } else if (error.errorCode === 'region_blocked') {
          classification = 'region_blocked';
          message = scrubbed;
          guidance = REGION_BLOCKED_COOKIE_GUIDANCE;
          keepAliveStatus = 'error';
          keepAliveError = scrubbed;
        } else if (
          error.errorCode === 'vm_unreachable_after_wake' ||
          error.errorCode === 'vm_suspended'
        ) {
          classification = 'failed';
          message = scrubbed;
          guidance = VM_UNREACHABLE_AFTER_WAKE_GUIDANCE;
          keepAliveStatus = 'error';
          keepAliveError = scrubbed;
        } else {
          classification = 'failed';
          message = scrubbed;
          guidance = GENERIC_COOKIE_FAILURE_GUIDANCE;
          keepAliveStatus = 'error';
          keepAliveError = scrubbed;
        }
      } else {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const scrubbed = scrubDiagnosticText(
          rawMessage.trim().length > 0 ? rawMessage : 'Unexpected cookie diagnostic error',
          this.redactor,
          account.cookies,
        );
        classification = 'error';
        message = scrubbed;
        guidance = INTERNAL_ERROR_GUIDANCE;
        keepAliveStatus = 'error';
        keepAliveError = scrubbed;
      }
    }

    const durationMs = Math.max(0, Math.round(this.nowMs() - startMs));
    const testedAt = this.clock().toISOString();

    const patchedAccount = await this.accountPool.patchKeepAlive(account.id, {
      lastPingAt: testedAt,
      lastStatus: keepAliveStatus,
      ...(keepAliveError !== undefined ? { lastError: keepAliveError } : {}),
    });
    const maskedAccount =
      patchedAccount ?? (await this.accountPool.getAccount(account.id)) ?? maskAccount(account);

    const testLog = await this.testLogStore.append({
      at: testedAt,
      testType: 'cookie',
      accountId: account.id,
      proxyId,
      route,
      classification,
      durationMs,
      message,
      guidance,
    });

    this.logger?.info('Completed account cookie diagnostic test', {
      accountId: account.id,
      route,
      proxyId,
      classification,
      durationMs,
    });

    return {
      account: maskedAccount,
      testLog,
      autoDisabled: false,
    };
  }

  private async runVideoTest(
    account: AccountRecord,
    clampedDurationSec: number,
  ): Promise<RunAccountTestResult> {
    const resolvedEgress = this.egressRouter.resolveRoute(account);
    const route: TestLogRoute = resolvedEgress.mode === 'direct' ? 'direct' : 'proxy';
    const proxyId = route === 'proxy' ? resolvedEgress.proxyId : null;
    const startMs = this.nowMs();
    const deadlineMs = startMs + this.videoTestTimeoutMs;

    let classification: TestLogClassification;
    let message: string;
    let guidance: string | null;
    let autoDisabled = false;
    let updatedAccount: MaskedAccountRecord | null = null;

    try {
      let job = await this.upstreamClient.createVideoJob(account, {
        model: MODEL_MUSE_VIDEO,
        prompt: DIAGNOSTIC_VIDEO_PROMPT,
        durationSeconds: clampedDurationSec,
      });

      let timedOut = false;
      while (!isTerminalVideoStatus(job.status)) {
        const remainingMs = deadlineMs - this.nowMs();
        if (remainingMs <= 0) {
          timedOut = true;
          break;
        }
        const waitMs = Math.min(this.videoTestPollIntervalMs, remainingMs);
        await this.sleep(waitMs);
        job = await this.upstreamClient.getVideoJob(account, job.id);
        if (!isTerminalVideoStatus(job.status) && this.nowMs() >= deadlineMs) {
          timedOut = true;
          break;
        }
      }

      if (timedOut) {
        classification = 'failed';
        message = `Video diagnostic test timed out after ${this.videoTestTimeoutMs}ms`;
        guidance = TIMEOUT_GUIDANCE;
      } else if (job.status === 'completed') {
        if (hasVideoJobMediaOutput(job)) {
          classification = 'ok';
          message =
            route === 'proxy'
              ? `Test video qua proxy thành công (${clampedDurationSec}s)`
              : `Test video trực tiếp thành công (${clampedDurationSec}s)`;
          guidance = null;
        } else {
          classification = 'failed';
          message = 'Upstream completed video job without media output';
          guidance = NO_MEDIA_GUIDANCE;
        }
      } else if (job.status === 'cancelled') {
        classification = 'failed';
        message = 'Video diagnostic job was cancelled upstream';
        guidance = CANCELLED_GUIDANCE;
      } else if (job.errorCode === 'region_blocked') {
        classification = 'region_blocked';
        message = scrubDiagnosticText(
          extractVideoJobErrorMessage(job) ??
            'Video generation blocked in current region (region_blocked)',
          this.redactor,
          account.cookies,
        );
        guidance = REGION_BLOCKED_VIDEO_GUIDANCE;
        updatedAccount = await this.accountPool.disableAccount(account.id, 'region_blocked');
        autoDisabled = true;
      } else if (job.errorCode === 'session_expired') {
        classification = 'session_expired';
        message = scrubDiagnosticText(
          extractVideoJobErrorMessage(job) ?? 'Upstream account session expired',
          this.redactor,
          account.cookies,
        );
        guidance = SESSION_EXPIRED_GUIDANCE;
        updatedAccount = await this.accountPool.patchKeepAlive(account.id, {
          lastPingAt: this.clock().toISOString(),
          lastStatus: 'session_expired',
          lastError: message,
        });
      } else {
        classification = 'failed';
        message = scrubDiagnosticText(
          extractVideoJobErrorMessage(job) ??
            (job.errorCode !== undefined
              ? `Video diagnostic test failed (${job.errorCode})`
              : 'Video diagnostic test failed'),
          this.redactor,
          account.cookies,
        );
        guidance = getVietnameseVideoFailureGuidance(job.errorCode);
      }
    } catch (error: unknown) {
      if (isStationError(error)) {
        const scrubbed = scrubDiagnosticText(error.message, this.redactor, account.cookies);
        if (error.errorCode === 'region_blocked') {
          classification = 'region_blocked';
          message = scrubbed;
          guidance = REGION_BLOCKED_VIDEO_GUIDANCE;
          updatedAccount = await this.accountPool.disableAccount(account.id, 'region_blocked');
          autoDisabled = true;
        } else if (error.errorCode === 'session_expired') {
          classification = 'session_expired';
          message = scrubbed;
          guidance = SESSION_EXPIRED_GUIDANCE;
          updatedAccount = await this.accountPool.patchKeepAlive(account.id, {
            lastPingAt: this.clock().toISOString(),
            lastStatus: 'session_expired',
            lastError: scrubbed,
          });
        } else {
          classification = 'failed';
          message = scrubbed;
          guidance = getVietnameseVideoFailureGuidance(error.errorCode);
        }
      } else {
        const rawMessage = error instanceof Error ? error.message : String(error);
        classification = 'error';
        message = scrubDiagnosticText(
          rawMessage.trim().length > 0 ? rawMessage : 'Unexpected video diagnostic error',
          this.redactor,
          account.cookies,
        );
        guidance = INTERNAL_ERROR_GUIDANCE;
      }
    }

    const durationMs = Math.max(0, Math.round(this.nowMs() - startMs));
    const testedAt = this.clock().toISOString();
    const maskedAccount =
      updatedAccount ?? (await this.accountPool.getAccount(account.id)) ?? maskAccount(account);

    const testLog = await this.testLogStore.append({
      at: testedAt,
      testType: 'video',
      accountId: account.id,
      proxyId,
      route,
      classification,
      durationMs,
      message,
      guidance,
    });

    this.logger?.info('Completed account video diagnostic test', {
      accountId: account.id,
      route,
      proxyId,
      classification,
      durationMs,
      autoDisabled,
    });

    return {
      account: maskedAccount,
      testLog,
      autoDisabled,
    };
  }
}
