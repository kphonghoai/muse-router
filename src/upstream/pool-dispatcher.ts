import {
  isStationError,
  notFoundError,
  poolExhaustedError,
} from '../errors/station-error.ts';
import { REDACTED_VALUE, SecretRedactor } from '../logger.ts';
import type { AccountPool, PickAccountOptions } from '../pool/account-pool.ts';
import { extractCookieSecretValues } from '../pool/cookie-parser.ts';
import type { AccountCookies, AccountRecord } from '../pool/types.ts';
import type {
  UpstreamChatRequest,
  UpstreamChatResponse,
  UpstreamClient,
  UpstreamImageRequest,
  UpstreamImageResponse,
  UpstreamVideoJob,
  UpstreamVideoRequest,
} from './upstream-client.ts';

/** Default maximum number of `session_expired` failovers per dispatch (3 total attempts). */
export const DEFAULT_MAX_SESSION_FAILOVERS = 2;

/** Result returned when {@link PoolDispatcher} executes a pooled upstream operation. */
export interface PoolDispatchResult<T> {
  readonly accountId: string;
  readonly result: T;
}

/** Options accepted by {@link PoolDispatcher.dispatch} and model helpers. */
export interface PoolDispatchAttemptOptions {
  readonly onAttempt?: (account: AccountRecord) => void;
}

/** Configuration options for constructing a {@link PoolDispatcher}. */
export interface PoolDispatcherOptions {
  readonly accountPool: AccountPool;
  readonly upstreamClient: UpstreamClient;
  readonly maxSessionFailovers?: number;
  readonly clock?: () => Date;
  readonly redactor?: SecretRedactor;
}

function validateMaxSessionFailovers(value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`maxSessionFailovers must be a non-negative integer, got ${value}`);
  }
  return value;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubKeepAliveError(
  rawMessage: string,
  redactor: SecretRedactor,
  cookies: AccountCookies,
): string {
  let scrubbed = redactor.redactErrorForPersistence(rawMessage);
  const secrets = extractCookieSecretValues(cookies).sort(
    (left, right) => right.length - left.length,
  );

  for (const secret of secrets) {
    scrubbed = scrubbed.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED_VALUE);
  }
  return scrubbed;
}

/**
 * Coordinates LRU account selection (`AccountPool.pickAccount()`), upstream execution
 * (`UpstreamClient`), bounded `session_expired` failover, and atomic per-account/pool
 * statistics recording (`recordSuccess` / `recordFailure`).
 */
export class PoolDispatcher {
  private readonly accountPool: AccountPool;
  private readonly upstreamClient: UpstreamClient;
  private readonly maxSessionFailovers: number;
  private readonly clock: () => Date;
  private readonly redactor: SecretRedactor;

  constructor(options: PoolDispatcherOptions) {
    this.accountPool = options.accountPool;
    this.upstreamClient = options.upstreamClient;
    this.maxSessionFailovers = validateMaxSessionFailovers(
      options.maxSessionFailovers ?? DEFAULT_MAX_SESSION_FAILOVERS,
    );
    this.clock = options.clock ?? (() => new Date());
    this.redactor = options.redactor ?? new SecretRedactor();
  }

  /**
   * Picks the least-recently-used eligible account, runs `operation`, and records either a
   * success or failure on that account and in cumulative `poolMeta`.
   *
   * On classified `session_expired` errors, marks `keepAlive.lastStatus = 'session_expired'`
   * (without auto-disabling `enabled`) and fails over to the next eligible LRU account up to
   * `maxSessionFailovers` times (default `2`, i.e., at most 3 total attempts).
   * Throws HTTP `503` `pool_exhausted` when no eligible enabled account is initially available.
   */
  async dispatch<T>(
    operation: (account: AccountRecord, client: UpstreamClient) => Promise<T>,
    pickOptions?: PickAccountOptions,
    attemptOptions?: PoolDispatchAttemptOptions,
  ): Promise<PoolDispatchResult<T>> {
    let account = await this.accountPool.pickAccount(pickOptions);
    if (account === null) {
      throw poolExhaustedError(
        pickOptions?.pinAccountId !== undefined
          ? `Pinned account "${pickOptions.pinAccountId}" is not eligible (missing, disabled, session_expired, or not video-capable)`
          : pickOptions?.requireVideoCapable === true
            ? 'No eligible healthy enabled video-capable accounts available in pool'
            : undefined,
      );
    }

    const attemptedAccountIds = new Set<string>();
    let failoversUsed = 0;

    for (;;) {
      attemptedAccountIds.add(account.id);
      attemptOptions?.onAttempt?.(account);

      try {
        const result = await operation(account, this.upstreamClient);
        await this.accountPool.recordSuccess(account.id);
        return {
          accountId: account.id,
          result,
        };
      } catch (error: unknown) {
        await this.accountPool.recordFailure(account.id);

        if (!isStationError(error) || error.errorCode !== 'session_expired') {
          throw error;
        }

        const safeError = scrubKeepAliveError(error.message, this.redactor, account.cookies);
        await this.accountPool.patchKeepAlive(account.id, {
          lastPingAt: this.clock().toISOString(),
          lastStatus: 'session_expired',
          lastError: safeError,
        });

        // Pinned dispatch never fails over to a different account.
        if (pickOptions?.pinAccountId !== undefined || failoversUsed >= this.maxSessionFailovers) {
          throw error;
        }

        const nextAccount = await this.accountPool.pickAccount(pickOptions);
        if (nextAccount === null || attemptedAccountIds.has(nextAccount.id)) {
          throw error;
        }

        failoversUsed += 1;
        account = nextAccount;
      }
    }
  }

  /** Dispatches a `muse-spark` chat completion over the next LRU account and records stats. */
  chatCompletion(
    request: UpstreamChatRequest,
    attemptOptions?: PoolDispatchAttemptOptions,
    pickOptions?: PickAccountOptions,
  ): Promise<PoolDispatchResult<UpstreamChatResponse>> {
    return this.dispatch(
      (account, client) => client.chatCompletion(account, request),
      pickOptions,
      attemptOptions,
    );
  }

  /** Dispatches a `muse-image` generation over the next LRU account and records stats. */
  generateImage(
    request: UpstreamImageRequest,
    attemptOptions?: PoolDispatchAttemptOptions,
    pickOptions?: PickAccountOptions,
  ): Promise<PoolDispatchResult<UpstreamImageResponse>> {
    return this.dispatch(
      (account, client) => client.generateImage(account, request),
      pickOptions,
      attemptOptions,
    );
  }

  /** Dispatches an async `muse-video` job creation over the next LRU video-capable account and records stats. */
  createVideoJob(
    request: UpstreamVideoRequest,
    attemptOptions?: PoolDispatchAttemptOptions,
    pickOptions?: PickAccountOptions,
  ): Promise<PoolDispatchResult<UpstreamVideoJob>> {
    return this.dispatch(
      (account, client) => client.createVideoJob(account, request),
      {
        ...pickOptions,
        requireVideoCapable: true,
      },
      attemptOptions,
    );
  }

  /** Polls an existing video job using its owning account ID, or throws HTTP `404` `not_found`. */
  async getVideoJob(accountId: string, jobId: string): Promise<UpstreamVideoJob> {
    const account = await this.accountPool.getAccountInternal(accountId);
    if (account === null) {
      throw notFoundError(`Account "${accountId}" not found`);
    }
    return this.upstreamClient.getVideoJob(account, jobId);
  }

  /** Cancels an existing video job using its owning account ID, or throws HTTP `404` `not_found`. */
  async cancelVideoJob(accountId: string, jobId: string): Promise<UpstreamVideoJob> {
    const account = await this.accountPool.getAccountInternal(accountId);
    if (account === null) {
      throw notFoundError(`Account "${accountId}" not found`);
    }
    return this.upstreamClient.cancelVideoJob(account, jobId);
  }
}
