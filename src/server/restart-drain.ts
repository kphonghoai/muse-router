import { StationError, type StationErrorOptions } from '../errors/station-error.ts';
import type { StationLogger } from '../logger.ts';

/** Default maximum wait time (10 minutes) for running jobs to finish during restart drain. */
export const DEFAULT_RESTART_DRAIN_TIMEOUT_MS = 10 * 60 * 1000;

/** Default interval in milliseconds for polling persisted job completion during drain. */
export const DEFAULT_RESTART_DRAIN_POLL_INTERVAL_MS = 250;

/** Default delay in milliseconds before invoking `onRestart` once ready to restart. */
export const DEFAULT_IMMEDIATE_RESTART_DELAY_MS = 80;

/** Lifecycle phase of the Station restart drain coordinator. */
export type RestartDrainPhase = 'idle' | 'draining' | 'restarting';

/** Job category tracked during restart draining. */
export type DrainingJobKind = 'chat' | 'image' | 'nano-banana' | 'video';

/** Secret-free descriptor of a running job holding up Station restart. */
export interface DrainingJobInfo {
  readonly id: string;
  readonly kind: DrainingJobKind;
  readonly model: string;
  readonly status: string;
  readonly startedAt: string;
}

/** Snapshot returned by `POST /admin/api/station/restart` and `GET /admin/api/station/restart`. */
export interface RestartDrainStatus {
  readonly ok: boolean;
  readonly status: RestartDrainPhase;
  readonly jobsRemaining: number;
  readonly activeJobs: readonly DrainingJobInfo[];
  readonly timeoutMs: number;
  readonly remainingTimeoutMs: number | null;
  readonly startedAt: string | null;
  readonly deadlineAt: string | null;
  readonly message: string;
}

/** Result returned by `POST /admin/api/station/restart/cancel`. */
export interface CancelDrainResult {
  readonly ok: boolean;
  readonly cancelled: boolean;
  readonly status: RestartDrainPhase;
  readonly jobsRemaining: number;
  readonly activeJobs: readonly DrainingJobInfo[];
  readonly message: string;
}

/** Handle returned when registering an in-flight `/v1` request with the drain guard. */
export interface InFlightJobHandle {
  readonly id: string;
  updateModel(model: string): void;
  release(): void;
}

/** Minimal drain guard interface consumed by `/v1` route handlers. */
export interface JobDrainGuard {
  isAcceptingNewJobs(): boolean;
  assertAcceptingNewJobs(): void;
  beginInFlightJob(input: {
    readonly kind: DrainingJobKind;
    readonly model: string;
  }): InFlightJobHandle;
  notifyJobStateChanged(): void;
}

/** Construction options accepted by {@link RestartDrainCoordinator}. */
export interface RestartDrainCoordinatorOptions {
  readonly listPersistedActiveJobs?: () => Promise<readonly DrainingJobInfo[]>;
  readonly onRestart?: () => Promise<void> | void;
  readonly drainTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly immediateRestartDelayMs?: number;
  readonly clock?: () => number;
  readonly logger?: StationLogger;
}

interface MutableInFlightJob {
  readonly id: string;
  readonly kind: DrainingJobKind;
  model: string;
  readonly startedAt: string;
}

function create503Error(message: string, headers?: Readonly<Record<string, string>>): StationError {
  const options: StationErrorOptions = {
    statusCode: 503,
    errorType: 'service_unavailable_error',
    ...(headers !== undefined ? { headers } : {}),
  };
  return new StationError('internal_error', message, options);
}

/**
 * Coordinates graceful Station restart draining:
 * - Rejects new `/v1` jobs with HTTP `503` while draining or restarting.
 * - Waits for in-flight HTTP jobs and persisted non-terminal video jobs to finish
 *   up to a bounded timeout before triggering `onRestart`.
 * - Supports cancelling an active drain before restart begins, and logs cut jobs on timeout.
 */
export class RestartDrainCoordinator implements JobDrainGuard {
  private readonly listPersistedActiveJobs: () => Promise<readonly DrainingJobInfo[]>;
  private readonly onRestart: (() => Promise<void> | void) | undefined;
  private readonly drainTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly immediateRestartDelayMs: number;
  private readonly clock: () => number;
  private readonly logger: StationLogger | undefined;

  private readonly inFlightJobs = new Map<string, MutableInFlightJob>();
  private inFlightSeq = 0;

  private phase: RestartDrainPhase = 'idle';
  private drainStartedAtMs: number | null = null;
  private drainDeadlineAtMs: number | null = null;
  private drainStartedAtIso: string | null = null;
  private drainDeadlineAtIso: string | null = null;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private immediateRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private evaluating = false;
  private pendingReevaluate = false;
  private disposed = false;

  constructor(options: RestartDrainCoordinatorOptions = {}) {
    const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_RESTART_DRAIN_TIMEOUT_MS;
    if (!Number.isFinite(drainTimeoutMs) || drainTimeoutMs <= 0) {
      throw new RangeError(`drainTimeoutMs must be positive, got ${drainTimeoutMs}`);
    }
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_RESTART_DRAIN_POLL_INTERVAL_MS;
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new RangeError(`pollIntervalMs must be positive, got ${pollIntervalMs}`);
    }
    const immediateRestartDelayMs =
      options.immediateRestartDelayMs ?? DEFAULT_IMMEDIATE_RESTART_DELAY_MS;
    if (!Number.isFinite(immediateRestartDelayMs) || immediateRestartDelayMs < 0) {
      throw new RangeError(
        `immediateRestartDelayMs must be non-negative, got ${immediateRestartDelayMs}`,
      );
    }

    this.listPersistedActiveJobs = options.listPersistedActiveJobs ?? (async () => []);
    this.onRestart = options.onRestart;
    this.drainTimeoutMs = Math.round(drainTimeoutMs);
    this.pollIntervalMs = Math.round(pollIntervalMs);
    this.immediateRestartDelayMs = Math.round(immediateRestartDelayMs);
    this.clock = options.clock ?? (() => Date.now());
    this.logger = options.logger;
  }

  /** Returns the current drain/restart lifecycle phase. */
  getPhase(): RestartDrainPhase {
    return this.phase;
  }

  /** Returns `true` only when the station is idle and accepting new `/v1` jobs. */
  isAcceptingNewJobs(): boolean {
    return this.phase === 'idle';
  }

  /** Throws HTTP `503` when the station is draining or restarting. */
  assertAcceptingNewJobs(): void {
    if (this.phase === 'idle') {
      return;
    }
    const message =
      this.phase === 'draining'
        ? 'Muse Station is draining for restart and not accepting new jobs'
        : 'Muse Station is restarting and not accepting new jobs';
    throw create503Error(message, { 'Retry-After': '10' });
  }

  /** Registers an in-flight synchronous `/v1` job request and returns a release handle. */
  beginInFlightJob(input: {
    readonly kind: DrainingJobKind;
    readonly model: string;
  }): InFlightJobHandle {
    this.inFlightSeq += 1;
    const id = `inflight_${this.inFlightSeq}`;
    const entry: MutableInFlightJob = {
      id,
      kind: input.kind,
      model: input.model,
      startedAt: new Date(this.clock()).toISOString(),
    };
    this.inFlightJobs.set(id, entry);

    let released = false;
    return {
      id,
      updateModel: (model: string): void => {
        if (!released) {
          entry.model = model;
        }
      },
      release: (): void => {
        if (released) {
          return;
        }
        released = true;
        if (this.inFlightJobs.delete(id)) {
          this.notifyJobStateChanged();
        }
      },
    };
  }

  /** Notifies the coordinator that an active job may have completed or changed status. */
  notifyJobStateChanged(): void {
    if (this.phase === 'draining' && !this.disposed) {
      void this.evaluateDrainProgress();
    }
  }

  /** Lists all currently running in-flight and persisted non-terminal jobs. */
  async listActiveJobs(): Promise<DrainingJobInfo[]> {
    const inFlight: DrainingJobInfo[] = Array.from(this.inFlightJobs.values()).map((job) => ({
      id: job.id,
      kind: job.kind,
      model: job.model,
      status: 'in_progress',
      startedAt: job.startedAt,
    }));

    const persisted = await this.listPersistedActiveJobs();
    if (persisted.length === 0) {
      return inFlight;
    }

    const seenIds = new Set(inFlight.map((job) => job.id));
    const combined = [...inFlight];
    for (const job of persisted) {
      if (!seenIds.has(job.id)) {
        seenIds.add(job.id);
        combined.push(job);
      }
    }
    return combined;
  }

  /** Returns the current restart/drain status snapshot for UI/operator polling. */
  async getStatus(): Promise<RestartDrainStatus> {
    const activeJobs = await this.listActiveJobs();
    const nowMs = this.clock();
    const remainingTimeoutMs =
      this.phase === 'draining' && this.drainDeadlineAtMs !== null
        ? Math.max(0, this.drainDeadlineAtMs - nowMs)
        : this.phase === 'restarting'
          ? 0
          : null;

    return {
      ok: true,
      status: this.phase,
      jobsRemaining: activeJobs.length,
      activeJobs,
      timeoutMs: this.drainTimeoutMs,
      remainingTimeoutMs,
      startedAt: this.drainStartedAtIso,
      deadlineAt: this.drainDeadlineAtIso,
      message: this.formatStatusMessage(this.phase, activeJobs.length),
    };
  }

  /**
   * Requests a safe restart:
   * - If no jobs are running, restarts immediately (after a brief flush delay).
   * - If jobs are running, enters `draining` state (rejecting new jobs with 503) and waits
   *   until all jobs finish or `drainTimeoutMs` elapses.
   */
  async requestRestart(): Promise<RestartDrainStatus> {
    if (this.onRestart === undefined) {
      throw create503Error(
        'Safe restart handler is only available when running Muse Station via CLI entry (dist/index.js)',
      );
    }

    if (this.phase === 'restarting') {
      return {
        ok: true,
        status: 'restarting',
        jobsRemaining: 0,
        activeJobs: [],
        timeoutMs: this.drainTimeoutMs,
        remainingTimeoutMs: 0,
        startedAt: this.drainStartedAtIso,
        deadlineAt: this.drainDeadlineAtIso,
        message: 'Trạm đang trong quá trình khởi động lại...',
      };
    }

    if (this.phase === 'draining') {
      return this.getStatus();
    }

    // Enter draining immediately before async job listing so concurrent /v1 requests are blocked.
    const nowMs = this.clock();
    this.phase = 'draining';
    this.drainStartedAtMs = nowMs;
    this.drainDeadlineAtMs = nowMs + this.drainTimeoutMs;
    this.drainStartedAtIso = new Date(nowMs).toISOString();
    this.drainDeadlineAtIso = new Date(this.drainDeadlineAtMs).toISOString();

    const activeJobs = await this.listActiveJobs();

    // Handle cancellation or disposal that occurred while awaiting job store read.
    if (this.phase !== 'draining' || this.disposed) {
      return this.getStatus();
    }

    if (activeJobs.length === 0) {
      this.phase = 'restarting';
      this.scheduleRestartCallback(this.immediateRestartDelayMs);
      return {
        ok: true,
        status: 'restarting',
        jobsRemaining: 0,
        activeJobs: [],
        timeoutMs: this.drainTimeoutMs,
        remainingTimeoutMs: 0,
        startedAt: this.drainStartedAtIso,
        deadlineAt: this.drainDeadlineAtIso,
        message: 'Đã gửi lệnh khởi động lại Trạm an toàn.',
      };
    }

    this.logger?.info(
      'Station entering restart drain mode; rejecting new jobs and waiting for running jobs to finish',
      {
        jobsRemaining: activeJobs.length,
        timeoutMs: this.drainTimeoutMs,
        jobIds: activeJobs.map((job) => job.id),
      },
    );

    this.startDrainTimers();

    return {
      ok: true,
      status: 'draining',
      jobsRemaining: activeJobs.length,
      activeJobs,
      timeoutMs: this.drainTimeoutMs,
      remainingTimeoutMs: Math.max(0, (this.drainDeadlineAtMs ?? nowMs) - this.clock()),
      startedAt: this.drainStartedAtIso,
      deadlineAt: this.drainDeadlineAtIso,
      message: this.formatStatusMessage('draining', activeJobs.length),
    };
  }

  /**
   * Cancels an active restart drain, returning the station to `idle` so new jobs are accepted again.
   * Throws HTTP `409` if the restart itself has already started.
   */
  async cancelDrain(): Promise<CancelDrainResult> {
    if (this.phase === 'restarting') {
      throw new StationError(
        'idempotency_conflict',
        'Trạm đã bắt đầu khởi động lại, không thể hủy.',
        {
          statusCode: 409,
          errorType: 'conflict_error',
        },
      );
    }

    const wasDraining = this.phase === 'draining';
    this.clearDrainTimers();
    this.resetDrainStateToIdle();

    const activeJobs = await this.listActiveJobs();
    if (wasDraining) {
      this.logger?.info('Station restart drain cancelled; accepting new jobs again', {
        jobsRemaining: activeJobs.length,
      });
    }

    return {
      ok: true,
      cancelled: wasDraining,
      status: 'idle',
      jobsRemaining: activeJobs.length,
      activeJobs,
      message: wasDraining
        ? 'Đã hủy chờ drain; Trạm tiếp tục nhận job mới.'
        : 'Trạm không ở trạng thái drain.',
    };
  }

  /**
   * Re-evaluates active jobs and deadline while draining.
   * Triggered automatically by poll/timeout timers and job-state notifications; also safe to invoke directly in tests.
   */
  async evaluateDrainProgress(): Promise<void> {
    if (this.phase !== 'draining' || this.disposed) {
      return;
    }
    if (this.evaluating) {
      this.pendingReevaluate = true;
      return;
    }

    this.evaluating = true;
    try {
      do {
        this.pendingReevaluate = false;
        if (this.phase !== 'draining' || this.disposed) {
          break;
        }

        const activeJobs = await this.listActiveJobs();
        if (this.phase !== 'draining' || this.disposed) {
          break;
        }

        if (activeJobs.length === 0) {
          const waitedMs = Math.max(
            0,
            this.clock() - (this.drainStartedAtMs ?? this.clock()),
          );
          this.clearDrainTimers();
          this.phase = 'restarting';
          this.logger?.info('All running jobs finished; proceeding with Station restart', {
            waitedMs,
          });
          this.scheduleRestartCallback(0);
          break;
        }

        const nowMs = this.clock();
        if (this.drainDeadlineAtMs !== null && nowMs >= this.drainDeadlineAtMs) {
          this.clearDrainTimers();
          this.phase = 'restarting';
          this.logger?.warn(
            'Station restart drain timed out; restarting anyway and cutting remaining running jobs',
            {
              timeoutMs: this.drainTimeoutMs,
              jobsRemaining: activeJobs.length,
              cutJobs: activeJobs.map((job) => ({
                id: job.id,
                kind: job.kind,
                model: job.model,
                status: job.status,
                startedAt: job.startedAt,
              })),
            },
          );
          this.scheduleRestartCallback(0);
          break;
        }
      } while (this.pendingReevaluate);
    } finally {
      this.evaluating = false;
    }
  }

  /** Stops all pending drain/restart timers during server shutdown. */
  dispose(): void {
    this.disposed = true;
    this.clearDrainTimers();
    if (this.immediateRestartTimer !== null) {
      clearTimeout(this.immediateRestartTimer);
      this.immediateRestartTimer = null;
    }
  }

  private formatStatusMessage(phase: RestartDrainPhase, jobsRemaining: number): string {
    if (phase === 'restarting') {
      return 'Đang khởi động lại Trạm an toàn...';
    }
    if (phase === 'draining') {
      return `Đang chờ ${jobsRemaining} job hoàn tất trước khi restart (từ chối job mới)...`;
    }
    return 'Trạm đang hoạt động bình thường.';
  }

  private resetDrainStateToIdle(): void {
    this.phase = 'idle';
    this.drainStartedAtMs = null;
    this.drainDeadlineAtMs = null;
    this.drainStartedAtIso = null;
    this.drainDeadlineAtIso = null;
  }

  private startDrainTimers(): void {
    this.clearDrainTimers();
    this.pollTimer = setInterval(() => {
      void this.evaluateDrainProgress();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();

    const remainingMs = Math.max(1, (this.drainDeadlineAtMs ?? this.clock()) - this.clock());
    this.timeoutTimer = setTimeout(() => {
      void this.evaluateDrainProgress();
    }, remainingMs);
    this.timeoutTimer.unref?.();
  }

  private clearDrainTimers(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.timeoutTimer !== null) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  private scheduleRestartCallback(delayMs: number): void {
    const restartHandler = this.onRestart;
    if (restartHandler === undefined || this.disposed) {
      return;
    }
    if (this.immediateRestartTimer !== null) {
      clearTimeout(this.immediateRestartTimer);
      this.immediateRestartTimer = null;
    }

    const invoke = (): void => {
      this.immediateRestartTimer = null;
      if (this.disposed) {
        return;
      }
      void Promise.resolve(restartHandler()).catch((error: unknown) => {
        this.resetDrainStateToIdle();
        this.logger?.error('Station restart failed', { error });
      });
    };

    if (delayMs <= 0) {
      invoke();
      return;
    }

    this.immediateRestartTimer = setTimeout(invoke, delayMs);
    this.immediateRestartTimer.unref?.();
  }
}
