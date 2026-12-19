import crypto from 'node:crypto';

import {
  DEFAULT_RELOGIN_FAILED_COOLDOWN_MS,
  DEFAULT_RELOGIN_WATCHDOG_INTERVAL_MS,
} from '../config.ts';
import { validationError } from '../errors/station-error.ts';
import { REDACTED_VALUE, SecretRedactor, type StationLogger } from '../logger.ts';
import type { AccountPool, Clock } from '../pool/account-pool.ts';
import type { AccountCookies, AccountRecord, MaskedAccountRecord } from '../pool/types.ts';
import type { SchedulerTimer } from '../scheduler/keep-alive-scheduler.ts';
import type { TestLogEntry, TestLogStore } from '../storage/test-log-store.ts';
import type { VaultEntryRecord, VaultStore } from '../storage/vault-store.ts';
import type { AccountTester } from '../upstream/account-tester.ts';
import {
  type ReloginMapDefaults,
  type ReloginMapDocument,
  type ReloginSlotMapping,
  findReloginSlotMapping,
  loadReloginMap,
} from './relogin-map.ts';
import type {
  AccountReloginStatus,
  EnqueueReloginResult,
  ReloginGlobalStatus,
  ReloginJobPhase,
  ReloginJobPublic,
  ReloginJobStatus,
  ReloginTrigger,
} from './types.ts';

const JOB_ID_BYTES = 8;
const MAX_RETAINED_JOBS = 100;

/** Context supplied to a {@link ReloginExecutor} when executing one relogin job. */
export interface ReloginExecutionContext {
  readonly jobId: string;
  readonly account: AccountRecord;
  readonly vaultEntry: VaultEntryRecord | null;
  readonly mapping: ReloginSlotMapping | null;
  readonly mapDefaults: ReloginMapDefaults | null;
  readonly onPhaseChange: (phase: ReloginJobPhase) => void;
}

/** Outcome returned by {@link ReloginExecutor.execute}. */
export type ReloginExecutionOutcome =
  | {
      readonly status: 'cookies_exported';
      readonly cookies: AccountCookies;
      readonly reason?: string | null;
    }
  | {
      readonly status: 'waiting_code';
      readonly reason: string;
      readonly errorCode?: string;
    }
  | {
      readonly status: 'manual';
      readonly reason: string;
      readonly errorCode?: string;
    }
  | {
      readonly status: 'failed';
      readonly reason: string;
      readonly errorCode?: string;
    };

/** Injectable GUI/automation executor invoked sequentially by {@link ReloginService}. */
export interface ReloginExecutor {
  execute(context: ReloginExecutionContext): Promise<ReloginExecutionOutcome>;
}

/** Options accepted by {@link ReloginService}. */
export interface ReloginServiceOptions {
  readonly accountPool: AccountPool;
  readonly vaultStore: VaultStore;
  readonly accountTester: AccountTester;
  readonly testLogStore: TestLogStore;
  readonly reloginMapPath: string;
  readonly executor: ReloginExecutor;
  readonly enabled?: boolean;
  readonly watchdogEnabled?: boolean;
  readonly watchdogIntervalMs?: number;
  readonly failedCooldownMs?: number;
  readonly mapLoader?: (filePath: string) => Promise<ReloginMapDocument | null>;
  readonly timer?: SchedulerTimer;
  readonly clock?: Clock;
  readonly logger?: StationLogger;
  readonly redactor?: SecretRedactor;
}

interface MutableReloginJob {
  readonly jobId: string;
  readonly accountId: string;
  accountLabel: string;
  vaultEntryId: string | null;
  slot: string | null;
  profileDirectory: string | null;
  route: string | null;
  readonly trigger: ReloginTrigger;
  status: ReloginJobStatus;
  phase: ReloginJobPhase;
  reason: string | null;
  errorCode: string | null;
  requiresEmailCode: boolean;
  readonly createdAt: string;
  startedAt: string | null;
  updatedAt: string;
  finishedAt: string | null;
}

function createNodeSchedulerTimer(): SchedulerTimer {
  let nextHandleId = 1;
  const handles = new Map<number, ReturnType<typeof setInterval>>();

  return {
    setInterval(callback: () => void, intervalMs: number): number {
      const id = nextHandleId++;
      const handle = setInterval(callback, intervalMs);
      handle.unref?.();
      handles.set(id, handle);
      return id;
    },
    clearInterval(handle: unknown): void {
      if (typeof handle !== 'number') {
        return;
      }
      const timer = handles.get(handle);
      if (timer !== undefined) {
        clearInterval(timer);
        handles.delete(handle);
      }
    },
  };
}

function validatePositiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
  return value;
}

function generateReloginJobId(existingIds: ReadonlySet<string>): string {
  let candidate = `rlg_${crypto.randomBytes(JOB_ID_BYTES).toString('hex')}`;
  while (existingIds.has(candidate)) {
    candidate = `rlg_${crypto.randomBytes(JOB_ID_BYTES).toString('hex')}`;
  }
  return candidate;
}

function toPublicJob(job: MutableReloginJob): ReloginJobPublic {
  return {
    jobId: job.jobId,
    accountId: job.accountId,
    accountLabel: job.accountLabel,
    vaultEntryId: job.vaultEntryId,
    slot: job.slot,
    profileDirectory: job.profileDirectory,
    route: job.route,
    trigger: job.trigger,
    status: job.status,
    phase: job.phase,
    reason: job.reason,
    errorCode: job.errorCode,
    requiresEmailCode: job.requiresEmailCode,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt,
  };
}

function scrubSecretText(
  rawText: string,
  redactor: SecretRedactor,
  password: string | null | undefined,
): string {
  let result = redactor.redactString(rawText);
  if (typeof password === 'string' && password.length > 0) {
    result = result.split(password).join(REDACTED_VALUE);
  }
  return result.replace(/\s+/g, ' ').trim().slice(0, 400);
}

function resolveLinkedVaultEntry(
  account: Pick<AccountRecord, 'id' | 'label'>,
  entries: readonly VaultEntryRecord[],
): VaultEntryRecord | null {
  for (const entry of entries) {
    if (entry.accountId === account.id) {
      return entry;
    }
  }
  const normalizedLabel = account.label.toLowerCase();
  for (const entry of entries) {
    const needle = entry.email.trim().toLowerCase();
    if (needle.length > 0 && normalizedLabel.includes(needle)) {
      return entry;
    }
  }
  return null;
}

function isCookieDeadForWatchdog(
  account: MaskedAccountRecord,
  latestCookieLog: TestLogEntry | undefined,
  lastDoneAtMs: number | null,
): boolean {
  if (account.needsRelogin) {
    return true;
  }
  if (latestCookieLog === undefined) {
    return false;
  }
  if (
    latestCookieLog.classification !== 'session_expired' &&
    latestCookieLog.classification !== 'failed' &&
    latestCookieLog.classification !== 'error'
  ) {
    return false;
  }

  const logAtMs = Date.parse(latestCookieLog.at);
  if (Number.isFinite(logAtMs)) {
    if (lastDoneAtMs !== null && logAtMs <= lastDoneAtMs) {
      return false;
    }
    if (account.keepAlive.lastStatus === 'ok' && account.keepAlive.lastPingAt !== null) {
      const pingMs = Date.parse(account.keepAlive.lastPingAt);
      if (Number.isFinite(pingMs) && pingMs > logAtMs) {
        return false;
      }
    }
  }

  return account.keepAlive.lastStatus !== 'ok';
}

/**
 * Coordinates automated account relogin jobs with strict single-job-per-account deduplication,
 * global single-driver FIFO serialization (because the GUI desktop has only one HandsDaemon driver),
 * periodic dead-cookie watchdog scanning, and zero-secret persistence/logging.
 */
export class ReloginService {
  private readonly accountPool: AccountPool;
  private readonly vaultStore: VaultStore;
  private readonly accountTester: AccountTester;
  private readonly testLogStore: TestLogStore;
  private readonly reloginMapPath: string;
  private readonly executor: ReloginExecutor;
  private readonly enabled: boolean;
  private readonly watchdogEnabled: boolean;
  private readonly watchdogIntervalMs: number;
  private readonly failedCooldownMs: number;
  private readonly mapLoader: (filePath: string) => Promise<ReloginMapDocument | null>;
  private readonly timer: SchedulerTimer;
  private readonly clock: Clock;
  private readonly logger: StationLogger | undefined;
  private readonly redactor: SecretRedactor;

  private readonly jobsById = new Map<string, MutableReloginJob>();
  private readonly jobHistoryOrder: string[] = [];
  private readonly fifoQueue: string[] = [];

  private activeJobId: string | null = null;
  private workerPromise: Promise<void> | null = null;
  private timerHandle: unknown = null;
  private activeScanPromise: Promise<number> | null = null;
  private lastScanAt: string | null = null;
  private lastEnqueuedCount = 0;
  private disposed = false;

  constructor(options: ReloginServiceOptions) {
    this.accountPool = options.accountPool;
    this.vaultStore = options.vaultStore;
    this.accountTester = options.accountTester;
    this.testLogStore = options.testLogStore;
    this.reloginMapPath = options.reloginMapPath;
    this.executor = options.executor;
    this.enabled = options.enabled ?? true;
    this.watchdogEnabled = options.watchdogEnabled ?? true;
    this.watchdogIntervalMs = validatePositiveInt(
      'watchdogIntervalMs',
      options.watchdogIntervalMs ?? DEFAULT_RELOGIN_WATCHDOG_INTERVAL_MS,
    );
    this.failedCooldownMs = validatePositiveInt(
      'failedCooldownMs',
      options.failedCooldownMs ?? DEFAULT_RELOGIN_FAILED_COOLDOWN_MS,
    );
    this.mapLoader = options.mapLoader ?? ((filePath) => loadReloginMap(filePath));
    this.timer = options.timer ?? createNodeSchedulerTimer();
    this.clock = options.clock ?? (() => new Date());
    this.logger = options.logger;
    this.redactor = options.redactor ?? options.logger?.redactor ?? new SecretRedactor();
  }

  /** Starts the periodic relogin watchdog when both relogin and watchdog are enabled. */
  startWatchdog(): void {
    if (this.disposed || !this.enabled || !this.watchdogEnabled) {
      return;
    }
    if (this.timerHandle !== null) {
      return;
    }

    this.timerHandle = this.timer.setInterval(() => {
      void this.runWatchdogOnce();
    }, this.watchdogIntervalMs);
  }

  /** Stops the periodic watchdog timer and waits for any active worker or scan to settle. */
  async stop(): Promise<void> {
    this.disposed = true;
    if (this.timerHandle !== null) {
      const handle = this.timerHandle;
      this.timerHandle = null;
      this.timer.clearInterval(handle);
    }
    if (this.activeScanPromise !== null) {
      await this.activeScanPromise.catch(() => undefined);
    }
    if (this.workerPromise !== null) {
      await this.workerPromise.catch(() => undefined);
    }
  }

  /**
   * Enqueues a relogin job for `accountId` (or returns `null` if the account does not exist).
   * Enforces per-account deduplication (`queued` / `running`) and global single-driver FIFO execution.
   */
  async enqueueRelogin(
    accountId: string,
    trigger: ReloginTrigger = 'manual',
  ): Promise<EnqueueReloginResult | null> {
    if (!this.enabled) {
      throw validationError('Auto-relogin is disabled by station configuration');
    }

    const account = await this.accountPool.getAccountInternal(accountId);
    if (account === null) {
      return null;
    }

    const existingActive = this.findActiveJobForAccount(accountId);
    if (existingActive !== null) {
      return {
        job: toPublicJob(existingActive),
        deduplicated: true,
        queuePosition: this.getQueuePosition(existingActive.jobId),
      };
    }

    const [vaultEntries, mapDoc] = await Promise.all([
      this.vaultStore.list(),
      this.safeLoadMap(),
    ]);
    const vaultEntry = resolveLinkedVaultEntry(account, vaultEntries);
    const mapping =
      mapDoc !== null
        ? findReloginSlotMapping(mapDoc, {
            accountId: account.id,
            email: vaultEntry?.email,
            accountLabel: account.label,
          })
        : null;

    const nowIso = this.clock().toISOString();
    const existingIds = new Set(this.jobsById.keys());
    const jobId = generateReloginJobId(existingIds);

    const job: MutableReloginJob = {
      jobId,
      accountId: account.id,
      accountLabel: account.label,
      vaultEntryId: vaultEntry?.id ?? null,
      slot: mapping?.slot ?? null,
      profileDirectory: mapping?.profileDirectory ?? null,
      route: mapping?.route ?? null,
      trigger,
      status: 'queued',
      phase: 'queued',
      reason: null,
      errorCode: null,
      requiresEmailCode: mapping?.requiresEmailCode ?? false,
      createdAt: nowIso,
      startedAt: null,
      updatedAt: nowIso,
      finishedAt: null,
    };

    this.jobsById.set(jobId, job);
    this.jobHistoryOrder.unshift(jobId);
    this.fifoQueue.push(jobId);
    this.pruneHistory();

    this.logger?.info('Enqueued relogin job', {
      jobId,
      accountId: account.id,
      slot: job.slot,
      route: job.route,
      trigger,
    });

    this.ensureWorkerRunning();

    return {
      job: toPublicJob(job),
      deduplicated: false,
      queuePosition: this.getQueuePosition(jobId),
    };
  }

  /** Returns the latest/active relogin status for a specific account ID, or `null` if account not found. */
  async getAccountStatus(accountId: string): Promise<AccountReloginStatus | null> {
    const account = await this.accountPool.getAccount(accountId);
    if (account === null) {
      return null;
    }

    const job = this.findLatestJobForAccount(accountId);
    const activeJob = this.activeJobId !== null ? this.jobsById.get(this.activeJobId) : undefined;
    return {
      accountId,
      job: job !== null ? toPublicJob(job) : null,
      queuePosition: job !== null ? this.getQueuePosition(job.jobId) : null,
      globalRunning: activeJob !== undefined,
      activeAccountId: activeJob?.accountId ?? null,
    };
  }

  /** Returns the global relogin queue, active job, recent job history, and watchdog status. */
  getGlobalStatus(): ReloginGlobalStatus {
    const activeJob =
      this.activeJobId !== null ? (this.jobsById.get(this.activeJobId) ?? null) : null;
    const jobs: ReloginJobPublic[] = [];
    for (const jobId of this.jobHistoryOrder) {
      const record = this.jobsById.get(jobId);
      if (record !== undefined) {
        jobs.push(toPublicJob(record));
      }
    }

    return {
      enabled: this.enabled,
      running: activeJob !== null,
      activeJob: activeJob !== null ? toPublicJob(activeJob) : null,
      queuedCount: this.fifoQueue.length,
      jobs,
      watchdog: {
        enabled: this.enabled && this.watchdogEnabled,
        intervalMs: this.watchdogIntervalMs,
        running: this.timerHandle !== null,
        scanInFlight: this.activeScanPromise !== null,
        lastScanAt: this.lastScanAt,
        lastEnqueuedCount: this.lastEnqueuedCount,
      },
    };
  }

  /** Waits for the currently active queue drain to finish (helpful in deterministic tests). */
  async waitForIdle(): Promise<void> {
    while (this.workerPromise !== null) {
      await this.workerPromise;
    }
  }

  /**
   * Scans accounts and cookie diagnostic test logs for dead cookies (`needsRelogin` or failed
   * cookie test), automatically enqueueing eligible accounts while skipping active, `waiting_code`,
   * `manual`, and cooldown-throttled failed accounts. Returns the number of newly enqueued jobs.
   */
  async runWatchdogOnce(): Promise<number> {
    if (this.disposed || !this.enabled || !this.watchdogEnabled) {
      return 0;
    }
    if (this.activeScanPromise !== null) {
      return this.activeScanPromise;
    }

    const scanPromise = this.executeWatchdogScan();
    this.activeScanPromise = scanPromise;
    try {
      return await scanPromise;
    } finally {
      if (this.activeScanPromise === scanPromise) {
        this.activeScanPromise = null;
      }
    }
  }

  private async executeWatchdogScan(): Promise<number> {
    const [accounts, cookieLogs, mapDoc, vaultEntries] = await Promise.all([
      this.accountPool.listAccounts(),
      this.testLogStore.list({ testType: 'cookie' }),
      this.safeLoadMap(),
      this.vaultStore.list(),
    ]);

    const latestCookieLogByAccount = new Map<string, TestLogEntry>();
    for (const entry of cookieLogs) {
      if (entry.accountId !== null && !latestCookieLogByAccount.has(entry.accountId)) {
        latestCookieLogByAccount.set(entry.accountId, entry);
      }
    }

    const nowMs = this.clock().getTime();
    let enqueued = 0;

    for (const account of accounts) {
      if (this.disposed) {
        break;
      }
      if (!account.enabled && account.disabledReason === 'region_blocked') {
        continue;
      }

      const active = this.findActiveJobForAccount(account.id);
      if (active !== null) {
        continue;
      }

      const latestJob = this.findLatestJobForAccount(account.id);
      if (latestJob !== null) {
        if (latestJob.status === 'waiting_code') {
          continue;
        }
        if (latestJob.status === 'manual') {
          const vaultEntry = resolveLinkedVaultEntry(account, vaultEntries);
          const currentMapping =
            mapDoc !== null
              ? findReloginSlotMapping(mapDoc, {
                  accountId: account.id,
                  email: vaultEntry?.email,
                  accountLabel: account.label,
                })
              : null;
          if (currentMapping === null || currentMapping.mode === 'manual') {
            continue;
          }
        }
        if (latestJob.status === 'failed' && latestJob.finishedAt !== null) {
          const finishedMs = Date.parse(latestJob.finishedAt);
          if (Number.isFinite(finishedMs) && nowMs - finishedMs < this.failedCooldownMs) {
            continue;
          }
        }
      }

      const lastDoneAtMs = this.findLastDoneTimestampMs(account.id);
      const latestCookieLog = latestCookieLogByAccount.get(account.id);
      if (!isCookieDeadForWatchdog(account, latestCookieLog, lastDoneAtMs)) {
        continue;
      }

      const res = await this.enqueueRelogin(account.id, 'watchdog');
      if (res !== null && !res.deduplicated) {
        enqueued += 1;
      }
    }

    this.lastScanAt = this.clock().toISOString();
    this.lastEnqueuedCount = enqueued;
    if (enqueued > 0) {
      this.logger?.info('Relogin watchdog enqueued dead-cookie accounts', { enqueued });
    }
    return enqueued;
  }

  private ensureWorkerRunning(): void {
    if (this.workerPromise !== null || this.disposed) {
      return;
    }

    const promise = this.drainQueue();
    this.workerPromise = promise;
    void promise.finally(() => {
      if (this.workerPromise === promise) {
        this.workerPromise = null;
      }
      if (!this.disposed && this.fifoQueue.length > 0) {
        this.ensureWorkerRunning();
      }
    });
  }

  private async drainQueue(): Promise<void> {
    while (!this.disposed) {
      const nextJobId = this.fifoQueue.shift();
      if (nextJobId === undefined) {
        return;
      }
      const job = this.jobsById.get(nextJobId);
      if (job === undefined || job.status !== 'queued') {
        continue;
      }
      await this.executeSingleJob(job);
    }
  }

  private async executeSingleJob(job: MutableReloginJob): Promise<void> {
    this.activeJobId = job.jobId;
    const startedIso = this.clock().toISOString();
    job.status = 'running';
    job.phase = 'checking_mapping';
    job.startedAt = startedIso;
    job.updatedAt = startedIso;

    let vaultPasswordForScrub: string | null = null;

    try {
      const account = await this.accountPool.getAccountInternal(job.accountId);
      if (account === null) {
        this.finishJob(job, 'failed', 'failed', 'account_not_found', 'Tài khoản không còn tồn tại trong pool.');
        return;
      }
      job.accountLabel = account.label;

      const [vaultEntries, mapDoc] = await Promise.all([
        this.vaultStore.list(),
        this.safeLoadMap(),
      ]);
      const vaultEntry = resolveLinkedVaultEntry(account, vaultEntries);
      vaultPasswordForScrub = vaultEntry?.password ?? null;
      job.vaultEntryId = vaultEntry?.id ?? null;

      const mapping =
        mapDoc !== null
          ? findReloginSlotMapping(mapDoc, {
              accountId: account.id,
              email: vaultEntry?.email,
              accountLabel: account.label,
            })
          : null;

      job.slot = mapping?.slot ?? null;
      job.profileDirectory = mapping?.profileDirectory ?? null;
      job.route = mapping?.route ?? null;
      job.requiresEmailCode = mapping?.requiresEmailCode ?? false;

      if (mapping === null || mapping.mode === 'manual' || mapping.profileDirectory === null) {
        const reason =
          mapping?.manualReason ??
          'Chưa xác định Chrome profile cho tài khoản này; cần đăng nhập thủ công.';
        this.finishJob(job, 'manual', 'manual', 'manual_profile_unknown', reason);
        return;
      }

      const outcome = await this.executor.execute({
        jobId: job.jobId,
        account,
        vaultEntry,
        mapping,
        mapDefaults: mapDoc?.defaults ?? null,
        onPhaseChange: (phase) => {
          if (job.status === 'running') {
            job.phase = phase;
            job.updatedAt = this.clock().toISOString();
          }
        },
      });

      if (outcome.status === 'waiting_code') {
        this.finishJob(
          job,
          'waiting_code',
          'waiting_code',
          outcome.errorCode ?? 'waiting_code',
          scrubSecretText(outcome.reason, this.redactor, vaultPasswordForScrub),
        );
        return;
      }

      if (outcome.status === 'manual') {
        this.finishJob(
          job,
          'manual',
          'manual',
          outcome.errorCode ?? 'manual_required',
          scrubSecretText(outcome.reason, this.redactor, vaultPasswordForScrub),
        );
        return;
      }

      if (outcome.status === 'failed') {
        this.finishJob(
          job,
          'failed',
          'failed',
          outcome.errorCode ?? 'relogin_failed',
          scrubSecretText(outcome.reason, this.redactor, vaultPasswordForScrub),
        );
        return;
      }

      // Apply exported cookies to Station via AccountPool (PATCH cookies semantics) and verify with cookie test.
      job.phase = 'patching_cookies';
      job.updatedAt = this.clock().toISOString();

      const patched = await this.accountPool.updateAccount(account.id, {
        cookies: outcome.cookies,
      });
      if (patched === null) {
        this.finishJob(job, 'failed', 'failed', 'account_not_found', 'Không tìm thấy tài khoản khi nạp cookie mới.');
        return;
      }

      job.phase = 'testing_cookie';
      job.updatedAt = this.clock().toISOString();

      const testResult = await this.accountTester.runTest(account.id, { kind: 'cookie' });
      if (testResult === null) {
        this.finishJob(job, 'failed', 'failed', 'account_not_found', 'Không tìm thấy tài khoản khi test cookie.');
        return;
      }

      if (testResult.testLog.classification === 'ok') {
        this.finishJob(
          job,
          'done',
          'completed',
          null,
          outcome.reason ?? 'Đã xuất cookie, nạp vào Station và test cookie thành công.',
        );
        return;
      }

      this.finishJob(
        job,
        'failed',
        'failed',
        `cookie_test_${testResult.testLog.classification}`,
        scrubSecretText(
          `Đã nạp cookie nhưng test cookie trả về ${testResult.testLog.classification}: ${testResult.testLog.message}`,
          this.redactor,
          vaultPasswordForScrub,
        ),
      );
    } catch (error: unknown) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeReason = scrubSecretText(
        rawMessage.length > 0 ? rawMessage : 'Unexpected relogin error',
        this.redactor,
        vaultPasswordForScrub,
      );
      this.finishJob(job, 'failed', 'failed', 'internal_error', safeReason);
    } finally {
      vaultPasswordForScrub = null;
      if (this.activeJobId === job.jobId) {
        this.activeJobId = null;
      }
    }
  }

  private finishJob(
    job: MutableReloginJob,
    status: ReloginJobStatus,
    phase: ReloginJobPhase,
    errorCode: string | null,
    reason: string | null,
  ): void {
    const finishedIso = this.clock().toISOString();
    job.status = status;
    job.phase = phase;
    job.errorCode = errorCode;
    job.reason = reason;
    job.updatedAt = finishedIso;
    job.finishedAt = finishedIso;

    this.logger?.info('Finished relogin job', {
      jobId: job.jobId,
      accountId: job.accountId,
      slot: job.slot,
      status,
      errorCode,
    });
  }

  private async safeLoadMap(): Promise<ReloginMapDocument | null> {
    try {
      return await this.mapLoader(this.reloginMapPath);
    } catch (error: unknown) {
      this.logger?.warn('Failed to load relogin-map.json', { error });
      return null;
    }
  }

  private findActiveJobForAccount(accountId: string): MutableReloginJob | null {
    for (const jobId of this.jobHistoryOrder) {
      const job = this.jobsById.get(jobId);
      if (
        job !== undefined &&
        job.accountId === accountId &&
        (job.status === 'queued' || job.status === 'running')
      ) {
        return job;
      }
    }
    return null;
  }

  private findLatestJobForAccount(accountId: string): MutableReloginJob | null {
    for (const jobId of this.jobHistoryOrder) {
      const job = this.jobsById.get(jobId);
      if (job !== undefined && job.accountId === accountId) {
        return job;
      }
    }
    return null;
  }

  private findLastDoneTimestampMs(accountId: string): number | null {
    for (const jobId of this.jobHistoryOrder) {
      const job = this.jobsById.get(jobId);
      if (job !== undefined && job.accountId === accountId && job.status === 'done' && job.finishedAt !== null) {
        const ms = Date.parse(job.finishedAt);
        if (Number.isFinite(ms)) {
          return ms;
        }
      }
    }
    return null;
  }

  private getQueuePosition(jobId: string): number | null {
    const job = this.jobsById.get(jobId);
    if (job === undefined) {
      return null;
    }
    if (job.status === 'running') {
      return 0;
    }
    if (job.status === 'queued') {
      const index = this.fifoQueue.indexOf(jobId);
      return index === -1 ? null : index + 1;
    }
    return null;
  }

  private pruneHistory(): void {
    while (this.jobHistoryOrder.length > MAX_RETAINED_JOBS) {
      const oldestId = this.jobHistoryOrder[this.jobHistoryOrder.length - 1];
      if (oldestId === undefined) {
        break;
      }
      const oldestJob = this.jobsById.get(oldestId);
      if (oldestJob !== undefined && (oldestJob.status === 'queued' || oldestJob.status === 'running')) {
        break;
      }
      this.jobHistoryOrder.pop();
      this.jobsById.delete(oldestId);
    }
  }
}
