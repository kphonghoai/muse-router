import {
  StationError,
  type StationErrorCode,
  notFoundError,
} from '../errors/station-error.ts';
import type { Clock } from '../pool/account-pool.ts';
import type { AccountRecord } from '../pool/types.ts';
import type { KeepAlivePingResult, SessionPinger } from '../scheduler/session-pinger.ts';
import {
  MODEL_MUSE_IMAGE,
  MODEL_MUSE_SPARK,
  MODEL_MUSE_VIDEO,
  type UpstreamChatRequest,
  type UpstreamChatResponse,
  type UpstreamClient,
  type UpstreamImageItem,
  type UpstreamImageRequest,
  type UpstreamImageResponse,
  type UpstreamOperationName,
  type UpstreamVideoJob,
  type UpstreamVideoJobStatus,
  type UpstreamVideoRequest,
} from './upstream-client.ts';

/** Non-secret diagnostic record of an invocation handled by {@link MockUpstreamClient}. */
export interface MockUpstreamCallRecord {
  readonly operation: UpstreamOperationName;
  readonly accountId: string;
  readonly jobId?: string;
}

/** Options for injecting deterministic failures into {@link MockUpstreamClient}. */
export interface MockErrorInjectionOptions {
  readonly accountId?: string;
  readonly once?: boolean;
  readonly message?: string;
}

/** Optional extra fields applied when updating a mock video job status. */
export interface MockVideoJobUpdate {
  readonly videoUrl?: string;
  readonly errorCode?: StationErrorCode;
}

/** Configuration options for constructing a {@link MockUpstreamClient}. */
export interface MockUpstreamClientOptions {
  readonly clock?: Clock;
  readonly defaultPingResult?: KeepAlivePingResult;
}

interface InjectedErrorRule {
  readonly operation: UpstreamOperationName | '*';
  readonly accountId?: string;
  readonly once: boolean;
  readonly error: StationError;
}

/**
 * Deterministic offline {@link UpstreamClient} and {@link SessionPinger} implementation.
 * Produces repeatable mock payloads for `muse-spark`, `muse-image`, `muse-video`, and session pings,
 * and supports fine-grained error injection with zero external network I/O.
 */
export class MockUpstreamClient implements UpstreamClient, SessionPinger {
  private readonly clock: Clock;
  private readonly defaultPingResult: KeepAlivePingResult;
  private readonly injectedErrors: InjectedErrorRule[] = [];
  private readonly videoJobs = new Map<string, UpstreamVideoJob>();
  private readonly calls: MockUpstreamCallRecord[] = [];
  private sequence = 0;

  constructor(options: MockUpstreamClientOptions = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.defaultPingResult = options.defaultPingResult ?? {
      status: 'ok',
      latencyMs: 1,
    };
  }

  /**
   * Registers an injected {@link StationError} (or {@link StationErrorCode}) for a specific
   * upstream operation (or `'*'` for all operations), optionally scoped to an `accountId` or single use.
   */
  injectError(
    operation: UpstreamOperationName | '*',
    errorOrCode: StationErrorCode | StationError,
    options: MockErrorInjectionOptions = {},
  ): void {
    const error =
      errorOrCode instanceof StationError
        ? errorOrCode
        : new StationError(errorOrCode, options.message);
    this.injectedErrors.push({
      operation,
      accountId: options.accountId,
      once: options.once ?? false,
      error,
    });
  }

  /** Removes all currently registered injected error rules. */
  clearInjectedErrors(): void {
    this.injectedErrors.length = 0;
  }

  /** Returns the non-secret ordered history of mock upstream calls (never includes cookies). */
  getCalls(): readonly MockUpstreamCallRecord[] {
    return this.calls.slice();
  }

  /** Clears recorded call history. */
  resetCalls(): void {
    this.calls.length = 0;
  }

  /** Updates the lifecycle status of an existing mock video job for deterministic polling tests. */
  setVideoJobStatus(
    jobId: string,
    status: UpstreamVideoJobStatus,
    update: MockVideoJobUpdate = {},
  ): UpstreamVideoJob {
    const existing = this.videoJobs.get(jobId);
    if (existing === undefined) {
      throw notFoundError(`Video job "${jobId}" not found`);
    }

    const updated: UpstreamVideoJob = {
      ...existing,
      status,
      updatedAt: this.clock().toISOString(),
      ...(update.videoUrl !== undefined ? { videoUrl: update.videoUrl } : {}),
      ...(update.errorCode !== undefined ? { errorCode: update.errorCode } : {}),
    };
    this.videoJobs.set(jobId, updated);
    return { ...updated };
  }

  /** Simulates a `muse-spark` chat completion with deterministic offline output. */
  async chatCompletion(
    account: AccountRecord,
    request: UpstreamChatRequest,
  ): Promise<UpstreamChatResponse> {
    this.calls.push({ operation: 'chatCompletion', accountId: account.id });
    this.throwIfInjected('chatCompletion', account.id);

    const now = this.clock();
    const id = this.nextId('chatcmpl_mock');
    const lastMessage = request.messages[request.messages.length - 1];
    const promptPreview = lastMessage?.content ?? '';
    const replyContent = `[mock:${account.id}] ${promptPreview}`.trim();
    const promptTokens = Math.max(1, Math.ceil(promptPreview.length / 4));
    const completionTokens = Math.max(1, Math.ceil(replyContent.length / 4));

    return {
      id,
      object: 'chat.completion',
      created: Math.floor(now.getTime() / 1000),
      model: request.model ?? MODEL_MUSE_SPARK,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: replyContent,
          },
          finishReason: 'stop',
        },
      ],
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
    };
  }

  /** Simulates a `muse-image` generation with deterministic local mock URLs. */
  async generateImage(
    account: AccountRecord,
    request: UpstreamImageRequest,
  ): Promise<UpstreamImageResponse> {
    this.calls.push({ operation: 'generateImage', accountId: account.id });
    this.throwIfInjected('generateImage', account.id);

    const now = this.clock();
    const count = Math.max(1, request.n ?? 1);
    const items: UpstreamImageItem[] = [];
    for (let index = 0; index < count; index += 1) {
      const imageId = this.nextId('img_mock');
      items.push({
        url: `https://mock.muse.local/images/${imageId}.png`,
        revisedPrompt: request.prompt,
      });
    }

    return {
      created: Math.floor(now.getTime() / 1000),
      model: request.model ?? MODEL_MUSE_IMAGE,
      data: items,
    };
  }

  /** Simulates creating an asynchronous `muse-video` job and stores it in memory. */
  async createVideoJob(
    account: AccountRecord,
    request: UpstreamVideoRequest,
  ): Promise<UpstreamVideoJob> {
    this.calls.push({ operation: 'createVideoJob', accountId: account.id });
    this.throwIfInjected('createVideoJob', account.id);

    const nowIso = this.clock().toISOString();
    const jobId = this.nextId('vid_mock');
    const job: UpstreamVideoJob = {
      id: jobId,
      object: 'video.job',
      model: request.model ?? MODEL_MUSE_VIDEO,
      status: 'queued',
      prompt: request.prompt,
      accountId: account.id,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.videoJobs.set(jobId, job);
    return { ...job };
  }

  /** Retrieves a previously created mock video job by ID, or throws HTTP `404` `not_found`. */
  async getVideoJob(account: AccountRecord, jobId: string): Promise<UpstreamVideoJob> {
    this.calls.push({ operation: 'getVideoJob', accountId: account.id, jobId });
    this.throwIfInjected('getVideoJob', account.id);

    const job = this.videoJobs.get(jobId);
    if (job === undefined) {
      throw notFoundError(`Video job "${jobId}" not found`);
    }
    return { ...job };
  }

  /** Cancels an existing mock video job by ID, or throws HTTP `404` `not_found`. */
  async cancelVideoJob(account: AccountRecord, jobId: string): Promise<UpstreamVideoJob> {
    this.calls.push({ operation: 'cancelVideoJob', accountId: account.id, jobId });
    this.throwIfInjected('cancelVideoJob', account.id);

    const job = this.videoJobs.get(jobId);
    if (job === undefined) {
      throw notFoundError(`Video job "${jobId}" not found`);
    }

    const cancelled: UpstreamVideoJob = {
      ...job,
      status: 'cancelled',
      updatedAt: this.clock().toISOString(),
    };
    this.videoJobs.set(jobId, cancelled);
    return { ...cancelled };
  }

  /** Simulates an offline session health ping; maps injected `session_expired` to `KeepAlivePingResult`. */
  async pingSession(account: AccountRecord): Promise<KeepAlivePingResult> {
    this.calls.push({ operation: 'pingSession', accountId: account.id });
    const injected = this.consumeInjectedError('pingSession', account.id);
    if (injected !== undefined) {
      if (injected.errorCode === 'session_expired') {
        return {
          status: 'session_expired',
          message: injected.message,
          latencyMs: 1,
        };
      }
      return {
        status: 'error',
        message: injected.message,
        latencyMs: 1,
      };
    }

    return { ...this.defaultPingResult };
  }

  /** Satisfies {@link SessionPinger} directly by delegating to {@link pingSession}. */
  ping(account: AccountRecord): Promise<KeepAlivePingResult> {
    return this.pingSession(account);
  }

  private nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}_${this.sequence}`;
  }

  private consumeInjectedError(
    operation: UpstreamOperationName,
    accountId: string,
  ): StationError | undefined {
    const matchIndex = this.injectedErrors.findIndex(
      (rule) =>
        (rule.operation === '*' || rule.operation === operation) &&
        (rule.accountId === undefined || rule.accountId === accountId),
    );
    if (matchIndex === -1) {
      return undefined;
    }

    const rule = this.injectedErrors[matchIndex];
    if (rule === undefined) {
      return undefined;
    }
    if (rule.once) {
      this.injectedErrors.splice(matchIndex, 1);
    }
    return rule.error;
  }

  private throwIfInjected(operation: UpstreamOperationName, accountId: string): void {
    const injected = this.consumeInjectedError(operation, accountId);
    if (injected !== undefined) {
      throw injected;
    }
  }
}
