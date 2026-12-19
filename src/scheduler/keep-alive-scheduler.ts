import { DEFAULT_KEEP_ALIVE_INTERVAL_MS } from '../config.ts';
import type { StationLogger } from '../logger.ts';
import type { AccountPool, Clock } from '../pool/account-pool.ts';
import type { AccountRecord } from '../pool/types.ts';
import type { KeepAlivePingResult, SessionPinger } from './session-pinger.ts';

/** Default maximum number of enabled accounts pinged concurrently in a single cycle. */
export const DEFAULT_KEEP_ALIVE_CONCURRENCY = 4;

/** Injectable timer abstraction enabling deterministic offline testing of periodic schedules. */
export interface SchedulerTimer {
  setInterval(callback: () => void, intervalMs: number): unknown;
  clearInterval(handle: unknown): void;
}

/** Aggregated execution summary returned by {@link KeepAliveScheduler.runOnce}. */
export interface KeepAliveCycleSummary {
  readonly skipped: boolean;
  readonly totalEnabled: number;
  readonly okCount: number;
  readonly expiredCount: number;
  readonly errorCount: number;
}

/** Configuration options for {@link KeepAliveScheduler}. */
export interface KeepAliveSchedulerOptions {
  readonly accountPool: AccountPool;
  readonly pinger: SessionPinger;
  readonly intervalMs?: number;
  readonly concurrency?: number;
  readonly clock?: Clock;
  readonly timer?: SchedulerTimer;
  readonly logger?: StationLogger;
}

function createNodeSchedulerTimer(): SchedulerTimer {
  let nextHandleId = 1;
  const handles = new Map<number, ReturnType<typeof setInterval>>();

  return {
    setInterval(callback: () => void, intervalMs: number): number {
      const id = nextHandleId++;
      const handle = setInterval(callback, intervalMs);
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

/**
 * Periodic 30-minute keep-alive scheduler that pings all enabled accounts with bounded
 * concurrency (default 4), patches only `keepAlive` metadata atomically by `accountId`,
 * guards against overlapping cycles, and cancels timers cleanly on {@link stop}.
 */
export class KeepAliveScheduler {
  private readonly accountPool: AccountPool;
  private readonly pinger: SessionPinger;
  private readonly intervalMs: number;
  private readonly concurrency: number;
  private readonly clock: Clock;
  private readonly timer: SchedulerTimer;
  private readonly logger: StationLogger | undefined;

  private timerHandle: unknown = null;
  private activeCycle: Promise<KeepAliveCycleSummary> | null = null;

  constructor(options: KeepAliveSchedulerOptions) {
    this.accountPool = options.accountPool;
    this.pinger = options.pinger;
    this.intervalMs = validatePositiveInt(
      'intervalMs',
      options.intervalMs ?? DEFAULT_KEEP_ALIVE_INTERVAL_MS,
    );
    this.concurrency = validatePositiveInt(
      'concurrency',
      options.concurrency ?? DEFAULT_KEEP_ALIVE_CONCURRENCY,
    );
    this.clock = options.clock ?? (() => new Date());
    this.timer = options.timer ?? createNodeSchedulerTimer();
    this.logger = options.logger;
  }

  /** Returns `true` when the periodic interval timer is currently active. */
  isRunning(): boolean {
    return this.timerHandle !== null;
  }

  /** Returns `true` while a keep-alive cycle is actively executing. */
  isCycleInFlight(): boolean {
    return this.activeCycle !== null;
  }

  /**
   * Starts the periodic keep-alive timer.
   * Does NOT ping immediately; the first tick executes after one full interval.
   */
  start(): void {
    if (this.timerHandle !== null) {
      return;
    }

    this.timerHandle = this.timer.setInterval(() => {
      void this.runOnce();
    }, this.intervalMs);
  }

  /**
   * Cancels the scheduled timer immediately and awaits any in-flight ping cycle so
   * shutdown completes with zero dangling timers or pending storage mutations.
   */
  async stop(): Promise<void> {
    if (this.timerHandle !== null) {
      const handle = this.timerHandle;
      this.timerHandle = null;
      this.timer.clearInterval(handle);
    }

    if (this.activeCycle !== null) {
      await this.activeCycle;
    }
  }

  /**
   * Executes a single keep-alive cycle across all currently enabled accounts with
   * bounded concurrency. Skips immediately if another cycle is already in flight.
   */
  async runOnce(): Promise<KeepAliveCycleSummary> {
    if (this.activeCycle !== null) {
      this.logger?.debug('Skipping overlapping keep-alive cycle');
      return {
        skipped: true,
        totalEnabled: 0,
        okCount: 0,
        expiredCount: 0,
        errorCount: 0,
      };
    }

    const cyclePromise = this.executeCycle();
    this.activeCycle = cyclePromise;
    try {
      return await cyclePromise;
    } finally {
      if (this.activeCycle === cyclePromise) {
        this.activeCycle = null;
      }
    }
  }

  private async executeCycle(): Promise<KeepAliveCycleSummary> {
    const enabledAccounts = await this.accountPool.listEnabledAccountsInternal();
    let okCount = 0;
    let expiredCount = 0;
    let errorCount = 0;

    if (enabledAccounts.length === 0) {
      return {
        skipped: false,
        totalEnabled: 0,
        okCount: 0,
        expiredCount: 0,
        errorCount: 0,
      };
    }

    let cursor = 0;
    const workerCount = Math.min(this.concurrency, enabledAccounts.length);

    const runWorker = async (): Promise<void> => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= enabledAccounts.length) {
          return;
        }
        const account = enabledAccounts[index];
        if (account === undefined) {
          continue;
        }

        const result = await this.pingAccountSafe(account);
        if (result.status === 'ok') {
          okCount += 1;
        } else if (result.status === 'session_expired') {
          expiredCount += 1;
        } else {
          errorCount += 1;
        }

        const pingedAt = this.clock().toISOString();
        await this.accountPool.patchKeepAlive(account.id, {
          lastPingAt: pingedAt,
          lastStatus: result.status,
          ...(result.status !== 'ok' && result.message !== undefined
            ? { lastError: result.message }
            : {}),
        });
      }
    };

    const workers: Array<Promise<void>> = [];
    for (let index = 0; index < workerCount; index += 1) {
      workers.push(runWorker());
    }
    await Promise.all(workers);

    this.logger?.info('Keep-alive cycle completed', {
      totalEnabled: enabledAccounts.length,
      okCount,
      expiredCount,
      errorCount,
    });

    return {
      skipped: false,
      totalEnabled: enabledAccounts.length,
      okCount,
      expiredCount,
      errorCount,
    };
  }

  private async pingAccountSafe(account: AccountRecord): Promise<KeepAlivePingResult> {
    try {
      return await this.pinger.ping(account);
    } catch (error: unknown) {
      const safeMessage =
        this.logger !== undefined
          ? this.logger.redactor.redactErrorForPersistence(error)
          : error instanceof Error
            ? error.message
            : String(error);
      this.logger?.warn('Keep-alive ping threw an unexpected error', {
        accountId: account.id,
        error,
      });
      return {
        status: 'error',
        message: safeMessage,
      };
    }
  }
}
