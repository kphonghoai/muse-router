import {
  DEFAULT_UPSTREAM_CHAT_TIMEOUT_MS,
  DEFAULT_UPSTREAM_IMAGE_TIMEOUT_MS,
  DEFAULT_UPSTREAM_PING_TIMEOUT_MS,
  DEFAULT_UPSTREAM_REQUEST_TIMEOUT_MS,
  DEFAULT_UPSTREAM_VIDEO_TIMEOUT_MS,
} from '../config.ts';
import {
  StationError,
  type StationErrorCode,
  agentNoMediaError,
  isStationError,
  notFoundError,
  sessionExpiredError,
  vmUnreachableAfterWakeError,
} from '../errors/station-error.ts';
import { REDACTED_VALUE, SecretRedactor, type StationLogger } from '../logger.ts';
import { extractCookieSecretValues } from '../pool/cookie-parser.ts';
import { DEFAULT_PROXY_ID, type AccountCookies, type AccountRecord } from '../pool/types.ts';
import { EgressRouter, type ResolvedEgressRoute } from '../proxy/egress-router.ts';
import {
  ProxyTransport,
  ProxyTransportError,
  type TransportResponse,
} from '../proxy/proxy-transport.ts';
import type { KeepAlivePingResult } from '../scheduler/session-pinger.ts';
import type { MediaStore } from '../storage/media-store.ts';
import {
  DEFAULT_NOISE_HISTORY_POLL_INTERVAL_MS,
  MuseNoiseClient,
  type NoiseHistoryPollSnapshot,
  type NoisePresentation,
  extractImageLocations,
  extractVideoLocation,
} from './muse-noise-client.ts';
import {
  type MuseSessionClassification,
  type MuseSessionFetchOutcome,
  type MuseTokenMintResult,
  MuseWireAdapter,
  type MuseWireRequest,
  type MuseWireVideoJob,
  type MuseWireVideoOutput,
} from './muse-wire-adapter.ts';
import {
  MODEL_MUSE_IMAGE,
  MODEL_MUSE_SPARK,
  MODEL_MUSE_VIDEO,
  type ResumeVideoJobInput,
  type UpstreamChatRequest,
  type UpstreamChatResponse,
  type UpstreamClient,
  type UpstreamImageItem,
  type UpstreamImageRequest,
  type UpstreamImageResponse,
  type UpstreamOperationName,
  type UpstreamVideoJobStatus,
  type UpstreamVideoRequest,
} from './upstream-client.ts';
import {
  DEFAULT_WAKE_SETTLE_DELAY_MS,
  HttpPageLoadVmWakeProvider,
  type VmWakeProvider,
  type WakeSleepFn,
} from './vm-wake.ts';
import { WebSocketUpgradeError } from './ws-transport.ts';

/** Default maximum warmup retry attempts for the live session endpoint. */
export const DEFAULT_MAX_SESSION_RETRIES = 3;

/** Default delay in milliseconds between session warmup retry attempts (1.5s). */
export const DEFAULT_SESSION_RETRY_DELAY_MS = 1_500;

/** Default maximum retry attempts for `POST /api/hatch/token`. */
export const DEFAULT_MAX_TOKEN_RETRIES = 2;

/** Default delay in milliseconds between token mint retry attempts (1s). */
export const DEFAULT_TOKEN_RETRY_DELAY_MS = 1_000;

/** Default maximum consecutive Noise reconnect attempts before failing a stalled video job. */
export const DEFAULT_MAX_VIDEO_RECONNECT_ATTEMPTS = 3;

/** Default base backoff delay in milliseconds between consecutive video reconnect attempts (2s). */
export const DEFAULT_VIDEO_RECONNECT_BASE_DELAY_MS = 2_000;

/** Default grace period in milliseconds before failing an image turn with `agent_no_media` (120s). */
export const DEFAULT_IMAGE_NO_MEDIA_GRACE_MS = 120_000;

/** Default grace period in milliseconds before failing a video job with `agent_no_media` (2000s). */
export const DEFAULT_VIDEO_NO_MEDIA_GRACE_MS = 2_000_000;

/**
 * Extended keep-alive / diagnostic ping result produced by
 * {@link MuseUpstreamClient.pingSessionDetailed}.
 */
export interface MuseSessionPingDetailedResult extends KeepAlivePingResult {
  readonly sessionKind?: MuseSessionClassification;
  readonly vmId?: string | null;
  readonly endpointUrl?: string | null;
  readonly vmState?: string | null;
  readonly wakeAttempted?: boolean;
  readonly vmUnreachableAfterWake?: boolean;
  readonly regionBlocked?: boolean;
  readonly plan?: string | null;
  readonly tokenCredit?: number | null;
  readonly route: 'direct' | 'proxy';
  readonly proxyId: string | null;
}

/** Callback invoked whenever upstream `Set-Cookie` headers rotate an account's cookie jar. */
export type OnCookiesRotatedCallback = (
  accountId: string,
  rotatedCookies: AccountCookies,
) => Promise<void> | void;

/** Callback invoked when background video polling updates a job's status or output. */
export type OnVideoJobUpdatedCallback = (job: MuseWireVideoJob) => Promise<void> | void;

/** Configuration options accepted by {@link MuseUpstreamClient}. */
export interface MuseUpstreamClientOptions {
  readonly transport: ProxyTransport;
  readonly baseUrl?: string;
  readonly noiseBaseUrl?: string | null;
  readonly adapter?: MuseWireAdapter;
  readonly vmWakeProvider?: VmWakeProvider;
  readonly mediaStore?: MediaStore;
  readonly getMediaBaseUrl?: () => string;
  readonly requestTimeoutMs?: number;
  readonly chatTimeoutMs?: number;
  readonly imageTimeoutMs?: number;
  readonly imageNoMediaGraceMs?: number;
  readonly videoTimeoutMs?: number;
  readonly videoNoMediaGraceMs?: number;
  readonly egressRouter?: EgressRouter;
  readonly pingTimeoutMs?: number;
  readonly maxSessionRetries?: number;
  readonly sessionRetryDelayMs?: number;
  readonly tokenRetryDelayMs?: number;
  readonly wakeSettleDelayMs?: number;
  readonly noiseHistoryPollIntervalMs?: number;
  readonly noiseHandshakeSettleQuietMs?: number;
  readonly noiseHandshakeSettleMaxMs?: number;
  readonly noiseCompletionQuietTicks?: number;
  readonly noiseSilenceQuietTicks?: number;
  readonly noiseMediaDebounceMs?: number;
  readonly onCookiesRotated?: OnCookiesRotatedCallback;
  readonly onVideoJobUpdated?: OnVideoJobUpdatedCallback;
  readonly getAccount?: (accountId: string) => Promise<AccountRecord | null>;
  readonly maxVideoReconnectAttempts?: number;
  readonly videoReconnectBaseDelayMs?: number;
  readonly sleep?: WakeSleepFn;
  readonly logger?: StationLogger;
  readonly redactor?: SecretRedactor;
  readonly clock?: () => Date;
}

interface ActiveNoiseVideoJob {
  readonly id: string;
  readonly accountId: string;
  readonly model: string;
  readonly prompt: string;
  readonly createdAt: string;
  updatedAt: string;
  status: UpstreamVideoJobStatus;
  videoUrl: string | undefined;
  output: MuseWireVideoOutput | undefined;
  errorCode: StationErrorCode | undefined;
  errorMessage: string | undefined;
  account: AccountRecord;
  noiseClient: MuseNoiseClient | null;
  readonly abortController: AbortController;
  cookies: AccountCookies;
  pollTimer: ReturnType<typeof setInterval> | null;
  pollStarterTimer: ReturnType<typeof setTimeout> | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  inFlightPoll: Promise<MuseWireVideoJob> | null;
  inFlightReconnect: Promise<MuseNoiseClient> | null;
  consecutiveReconnectFailures: number;
  nextReconnectAtMs: number;
  readonly graceOriginAtMs: number;
  noMediaFirstSeenAtMs: number | null;
  noMediaText: string | null;
  closed: boolean;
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
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubErrorText(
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

function isTerminalStatus(status: UpstreamVideoJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function formatChatPrompt(request: UpstreamChatRequest): string {
  if (request.messages.length === 1) {
    return request.messages[0]?.content ?? '';
  }
  const lines: string[] = [];
  for (const msg of request.messages) {
    if (msg.role === 'system') {
      lines.push(`System: ${msg.content}`);
    } else if (msg.role === 'assistant') {
      lines.push(`Assistant: ${msg.content}`);
    } else {
      lines.push(msg.content);
    }
  }
  return lines.join('\n\n');
}

function formatImagePrompt(request: UpstreamImageRequest): string {
  const sizeHint = request.size !== undefined ? ` (size ${request.size})` : '';
  const aspectHint = request.aspectRatio !== undefined ? ` (aspect ratio ${request.aspectRatio})` : '';
  const countHint =
    request.n !== undefined && request.n > 1 ? ` (generate ${request.n} variations)` : '';
  return `Generate an image: ${request.prompt}${sizeHint}${aspectHint}${countHint}`;
}

function formatVideoPrompt(request: UpstreamVideoRequest): string {
  const aspectRatio = request.aspectRatio ?? '16:9';
  const duration = request.durationSeconds ?? 5;
  return `Create a high quality motion video based on this prompt: "${request.prompt}". Aspect ratio: ${aspectRatio}, duration: ${duration}s. Generate the video now.`;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Real proxied {@link UpstreamClient} implementing the full proven `muse.ai` / Hatch protocol:
 * 1. Live session fetch (`vm_state=live`) with Chrome browser headers, warmup retries, and strict
 *    `vm_id` / `endpoint_url` + `vm_state` / `status` validation.
 * 2. Suspended microVM wake via {@link VmWakeProvider} (default pure-HTTP page-load wake) with
 *    strict wake-then-retry-once semantics (never blind-retrying a sleeping VM).
 * 3. `POST /api/hatch/token` (`{ vmAddress, vmName }`) -> Noise WSS URL derivation.
 * 4. `Noise_XX_25519_AESGCM_SHA256` WebSocket handshake and protobuf RPC transport (`/chat/subscribe`,
 *    `/chat/stream`, 400ms `/chat/history`, chunked `/fs/read`, `/session/delete`).
 * 5. `Set-Cookie` rotation merging (ignoring `Max-Age=0`) persisted back through {@link AccountPool}.
 * 6. Configurable timeouts defaulting to 180s for chat/image and 2600s for video.
 */
export class MuseUpstreamClient implements UpstreamClient {
  private readonly transport: ProxyTransport;
  private readonly adapter: MuseWireAdapter;
  private readonly vmWakeProvider: VmWakeProvider;
  private readonly mediaStore: MediaStore | undefined;
  private readonly getMediaBaseUrl: (() => string) | undefined;
  private readonly requestTimeoutMs: number;
  private readonly chatTimeoutMs: number;
  private readonly imageTimeoutMs: number;
  private readonly imageNoMediaGraceMs: number;
  private readonly videoTimeoutMs: number;
  private readonly videoNoMediaGraceMs: number;
  private readonly egressRouter: EgressRouter;
  private readonly pingTimeoutMs: number;
  private readonly maxSessionRetries: number;
  private readonly sessionRetryDelayMs: number;
  private readonly tokenRetryDelayMs: number;
  private readonly noiseHistoryPollIntervalMs: number;
  private readonly noiseHandshakeSettleQuietMs: number;
  private readonly noiseHandshakeSettleMaxMs: number;
  private readonly noiseCompletionQuietTicks: number;
  private readonly noiseSilenceQuietTicks: number;
  private readonly noiseMediaDebounceMs: number;
  private readonly onCookiesRotated: OnCookiesRotatedCallback | undefined;
  private readonly onVideoJobUpdated: OnVideoJobUpdatedCallback | undefined;
  private readonly getAccount: ((accountId: string) => Promise<AccountRecord | null>) | undefined;
  private readonly maxVideoReconnectAttempts: number;
  private readonly videoReconnectBaseDelayMs: number;
  private readonly sleep: WakeSleepFn;
  private readonly logger: StationLogger | undefined;
  private readonly redactor: SecretRedactor;
  private readonly clock: () => Date;
  private readonly activeVideoJobs = new Map<string, ActiveNoiseVideoJob>();

  constructor(options: MuseUpstreamClientOptions) {
    this.transport = options.transport;
    this.logger = options.logger;
    this.redactor = options.redactor ?? options.logger?.redactor ?? new SecretRedactor();
    this.clock = options.clock ?? (() => new Date());
    this.sleep = options.sleep ?? defaultSleep;
    this.mediaStore = options.mediaStore;
    this.getMediaBaseUrl = options.getMediaBaseUrl;
    this.onCookiesRotated = options.onCookiesRotated;
    this.onVideoJobUpdated = options.onVideoJobUpdated;
    this.getAccount = options.getAccount;

    this.requestTimeoutMs = validatePositiveInt(
      'requestTimeoutMs',
      options.requestTimeoutMs ?? DEFAULT_UPSTREAM_REQUEST_TIMEOUT_MS,
    );
    this.chatTimeoutMs = validatePositiveInt(
      'chatTimeoutMs',
      options.chatTimeoutMs ?? DEFAULT_UPSTREAM_CHAT_TIMEOUT_MS,
    );
    this.imageTimeoutMs = validatePositiveInt(
      'imageTimeoutMs',
      options.imageTimeoutMs ?? DEFAULT_UPSTREAM_IMAGE_TIMEOUT_MS,
    );
    this.imageNoMediaGraceMs = validatePositiveInt(
      'imageNoMediaGraceMs',
      options.imageNoMediaGraceMs ?? DEFAULT_IMAGE_NO_MEDIA_GRACE_MS,
    );
    this.videoTimeoutMs = validatePositiveInt(
      'videoTimeoutMs',
      options.videoTimeoutMs ?? DEFAULT_UPSTREAM_VIDEO_TIMEOUT_MS,
    );
    this.videoNoMediaGraceMs = validatePositiveInt(
      'videoNoMediaGraceMs',
      options.videoNoMediaGraceMs ?? DEFAULT_VIDEO_NO_MEDIA_GRACE_MS,
    );
    this.egressRouter =
      options.egressRouter ??
      new EgressRouter({
        redactor: this.redactor,
        logger: this.logger,
      });
    this.pingTimeoutMs = validatePositiveInt(
      'pingTimeoutMs',
      options.pingTimeoutMs ?? DEFAULT_UPSTREAM_PING_TIMEOUT_MS,
    );
    if (options.adapter !== undefined) {
      this.adapter = options.adapter;
    } else if (options.baseUrl !== undefined) {
      this.adapter = new MuseWireAdapter({
        baseUrl: options.baseUrl,
        noiseBaseUrl: options.noiseBaseUrl,
        redactor: this.redactor,
        clock: this.clock,
      });
    } else {
      throw new Error('MuseUpstreamClient requires either "adapter" or "baseUrl"');
    }

    const loopback = isLoopbackUrl(this.adapter.baseUrl);
    this.maxSessionRetries = validatePositiveInt(
      'maxSessionRetries',
      options.maxSessionRetries ?? DEFAULT_MAX_SESSION_RETRIES,
    );
    this.sessionRetryDelayMs =
      options.sessionRetryDelayMs ?? (loopback ? 10 : DEFAULT_SESSION_RETRY_DELAY_MS);
    this.tokenRetryDelayMs =
      options.tokenRetryDelayMs ?? (loopback ? 10 : DEFAULT_TOKEN_RETRY_DELAY_MS);
    this.noiseHistoryPollIntervalMs =
      options.noiseHistoryPollIntervalMs ??
      (loopback ? 150 : DEFAULT_NOISE_HISTORY_POLL_INTERVAL_MS);
    this.noiseHandshakeSettleQuietMs =
      options.noiseHandshakeSettleQuietMs ?? (loopback ? 10 : 350);
    this.noiseHandshakeSettleMaxMs =
      options.noiseHandshakeSettleMaxMs ?? (loopback ? 40 : 1_500);
    this.noiseCompletionQuietTicks = options.noiseCompletionQuietTicks ?? (loopback ? 1 : 12);
    this.noiseSilenceQuietTicks = options.noiseSilenceQuietTicks ?? (loopback ? 2 : 25);
    this.noiseMediaDebounceMs = options.noiseMediaDebounceMs ?? (loopback ? 15 : 1_500);
    this.maxVideoReconnectAttempts = validatePositiveInt(
      'maxVideoReconnectAttempts',
      options.maxVideoReconnectAttempts ?? DEFAULT_MAX_VIDEO_RECONNECT_ATTEMPTS,
    );
    this.videoReconnectBaseDelayMs =
      options.videoReconnectBaseDelayMs ?? (loopback ? 25 : DEFAULT_VIDEO_RECONNECT_BASE_DELAY_MS);

    this.vmWakeProvider =
      options.vmWakeProvider ??
      new HttpPageLoadVmWakeProvider({
        transport: this.transport,
        adapter: this.adapter,
        settleDelayMs: options.wakeSettleDelayMs ?? (loopback ? 15 : DEFAULT_WAKE_SETTLE_DELAY_MS),
        sleep: this.sleep,
        logger: this.logger,
      });
  }

  /** Returns the configured effective timeout values in milliseconds for diagnostics and tests. */
  getTimeouts(): {
    readonly requestTimeoutMs: number;
    readonly chatTimeoutMs: number;
    readonly imageTimeoutMs: number;
    readonly videoTimeoutMs: number;
    readonly pingTimeoutMs: number;
  } {
    return {
      requestTimeoutMs: this.requestTimeoutMs,
      chatTimeoutMs: this.chatTimeoutMs,
      imageTimeoutMs: this.imageTimeoutMs,
      videoTimeoutMs: this.videoTimeoutMs,
      pingTimeoutMs: this.pingTimeoutMs,
    };
  }

  /** Cleanly aborts all active background video pollers and closes open Noise sockets. */
  close(): void {
    for (const job of this.activeVideoJobs.values()) {
      this.teardownActiveVideoJob(job);
    }
    this.activeVideoJobs.clear();
  }

  /** Executes a `muse-spark` chat completion over Noise WSS routed through `account.proxyId`. */
  async chatCompletion(
    account: AccountRecord,
    request: UpstreamChatRequest,
  ): Promise<UpstreamChatResponse> {
    const prompt = formatChatPrompt(request);
    const { noiseClient, activeCookies } = await this.openAuthenticatedNoiseSession(
      'chatCompletion',
      account,
    );

    try {
      const turn = await noiseClient.chat(prompt, {
        newSession: true,
        timeoutMs: this.chatTimeoutMs,
      });

      if (turn.sessionId.length > 0) {
        await noiseClient.deleteSession(turn.sessionId).catch(() => undefined);
      }

      const content = turn.text.trim();
      if (content.length === 0) {
        throw this.createUpstreamError('Upstream chat response contained no text content');
      }

      const promptTokens = estimateTokens(prompt);
      const completionTokens = estimateTokens(content);
      return {
        id: `chatcmpl_${turn.sessionId.replace(/-/g, '').slice(0, 16) || 'muse'}`,
        object: 'chat.completion',
        created: Math.floor(this.clock().getTime() / 1000),
        model: request.model ?? MODEL_MUSE_SPARK,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content,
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
    } catch (error: unknown) {
      throw this.normalizeNoiseOperationError(error, activeCookies);
    } finally {
      noiseClient.close();
    }
  }

  /** Executes a `muse-image` generation over Noise WSS + `/fs/read` routed through `account.proxyId`. */
  async generateImage(
    account: AccountRecord,
    request: UpstreamImageRequest,
  ): Promise<UpstreamImageResponse> {
    const prompt = formatImagePrompt(request);
    const { noiseClient, activeCookies, routedAccount } = await this.openAuthenticatedNoiseSession(
      'generateImage',
      account,
    );

    let sessionIdToDelete: string | null = null;
    try {
      const turn = await noiseClient.chat(prompt, {
        newSession: true,
        waitForKind: 'image',
        timeoutMs: this.imageTimeoutMs,
        noMediaGraceMs: this.imageNoMediaGraceMs,
        shouldFailFastNoMedia: (text) =>
          this.adapter.classifyNoMediaText('image', text, activeCookies).errorCode !==
          'agent_no_media',
        clock: this.clock,
      });
      sessionIdToDelete = turn.sessionId;

      const imagePresentations = turn.presentations.filter(
        (p) =>
          p.kind === 'image' ||
          (p.images !== undefined && p.images.length > 0) ||
          p.imagePath !== undefined,
      );

      if (imagePresentations.length === 0) {
        throw this.adapter.classifyNoMediaText('image', turn.text, activeCookies);
      }

      const items: UpstreamImageItem[] = [];
      for (const pres of imagePresentations) {
        const locations = extractImageLocations(pres);
        for (const loc of locations) {
          const resolvedUrl = await this.resolveMediaUrl(
            routedAccount,
            noiseClient,
            'img',
            loc.path,
            loc.url,
            loc.mimeType,
          );
          if (resolvedUrl !== null) {
            items.push({
              url: resolvedUrl,
              revisedPrompt: request.prompt,
            });
          }
        }
      }

      if (items.length === 0) {
        throw agentNoMediaError('Upstream image generation returned no media');
      }

      return {
        created: Math.floor(this.clock().getTime() / 1000),
        model: request.model ?? MODEL_MUSE_IMAGE,
        data: items,
      };
    } catch (error: unknown) {
      throw this.normalizeNoiseOperationError(error, activeCookies);
    } finally {
      if (sessionIdToDelete !== null && sessionIdToDelete.length > 0) {
        await noiseClient.deleteSession(sessionIdToDelete).catch(() => undefined);
      }
      noiseClient.close();
    }
  }

  /**
   * Submits a `muse-video` generation job over Noise WSS (`/chat/stream`) and starts background
   * 400ms `/chat/history` polling (up to `videoTimeoutMs` = 2600s), returning immediately with
   * `status: 'queued'` so `POST /v1/videos` is non-blocking.
   */
  async createVideoJob(
    account: AccountRecord,
    request: UpstreamVideoRequest,
  ): Promise<MuseWireVideoJob> {
    const prompt = formatVideoPrompt(request);
    const { noiseClient, activeCookies, routedAccount } = await this.openAuthenticatedNoiseSession(
      'createVideoJob',
      account,
    );

    try {
      const started = await noiseClient.startChatStream(prompt, { newSession: true });
      if (started.response.status !== 200) {
        noiseClient.close();
        throw this.adapter.classifyNoiseError(
          started.response.status,
          started.response.body,
          activeCookies,
        );
      }

      const nowDate = this.clock();
      const nowIso = nowDate.toISOString();
      const job: ActiveNoiseVideoJob = {
        id: started.sessionId,
        accountId: routedAccount.id,
        model: request.model ?? MODEL_MUSE_VIDEO,
        prompt: request.prompt,
        createdAt: nowIso,
        updatedAt: nowIso,
        status: 'queued',
        videoUrl: undefined,
        output: undefined,
        errorCode: undefined,
        errorMessage: undefined,
        account: { ...routedAccount, cookies: activeCookies },
        noiseClient: null,
        abortController: new AbortController(),
        cookies: activeCookies,
        pollTimer: null,
        pollStarterTimer: null,
        timeoutTimer: null,
        inFlightPoll: null,
        inFlightReconnect: null,
        consecutiveReconnectFailures: 0,
        nextReconnectAtMs: 0,
        graceOriginAtMs: nowDate.getTime(),
        noMediaFirstSeenAtMs: null,
        noMediaText: null,
        closed: false,
      };
      this.attachVideoJobNoiseClient(job, noiseClient);

      this.activeVideoJobs.set(job.id, job);
      this.startBackgroundVideoPolling(job, false);

      return this.snapshotVideoJob(job);
    } catch (error: unknown) {
      noiseClient.close();
      throw this.normalizeNoiseOperationError(error, activeCookies);
    }
  }

  /**
   * Resumes background Noise `/chat/history` polling for an existing non-terminal persisted video
   * job without creating a new upstream `/chat/stream` job. Idempotent if already tracked.
   */
  resumeVideoJob(account: AccountRecord, persisted: ResumeVideoJobInput): void {
    if (isTerminalStatus(persisted.status)) {
      return;
    }
    if (this.activeVideoJobs.has(persisted.id)) {
      return;
    }

    const { account: routedAccount } = this.resolveAccountEgressSync(account);
    const job: ActiveNoiseVideoJob = {
      id: persisted.id,
      accountId: routedAccount.id,
      model: persisted.model.length > 0 ? persisted.model : MODEL_MUSE_VIDEO,
      prompt: persisted.prompt ?? '',
      createdAt: persisted.createdAt,
      updatedAt: persisted.updatedAt,
      status: persisted.status,
      videoUrl: undefined,
      output: undefined,
      errorCode: undefined,
      errorMessage: undefined,
      account: { ...routedAccount, cookies: routedAccount.cookies },
      noiseClient: null,
      abortController: new AbortController(),
      cookies: account.cookies,
      pollTimer: null,
      pollStarterTimer: null,
      timeoutTimer: null,
      inFlightPoll: null,
      inFlightReconnect: null,
      consecutiveReconnectFailures: 0,
      nextReconnectAtMs: 0,
      graceOriginAtMs: this.clock().getTime(),
      noMediaFirstSeenAtMs: null,
      noMediaText: null,
      closed: false,
    };

    this.activeVideoJobs.set(job.id, job);
    this.logger?.info('Resumed background polling for persisted video job', {
      upstreamJobId: job.id,
      accountId: account.id,
      status: job.status,
    });
    this.startBackgroundVideoPolling(job, true);
  }

  /**
   * Polls an existing `muse-video` job via the owning account's Noise `/chat/history` stream,
   * re-bootstrapping the Noise connection if the socket died, and downloading the completed output
   * via `/fs/read` into a downloadable URL when ready.
   */
  async getVideoJob(account: AccountRecord, jobId: string): Promise<MuseWireVideoJob> {
    const job = this.activeVideoJobs.get(jobId);
    if (job === undefined || job.accountId !== account.id) {
      throw notFoundError(`Video job "${jobId}" not found`);
    }

    if (isTerminalStatus(job.status)) {
      return this.snapshotVideoJob(job);
    }

    // Refresh account credentials/proxy metadata in case cookies rotated since job creation.
    const { account: routedAccount } = this.resolveAccountEgressSync(account);
    job.account = routedAccount;
    job.cookies = routedAccount.cookies;

    return this.pollActiveVideoJobOnce(job, true);
  }

  /** Cancels an existing `muse-video` job via Noise `/session/delete` and closes its socket. */
  async cancelVideoJob(account: AccountRecord, jobId: string): Promise<MuseWireVideoJob> {
    const job = this.activeVideoJobs.get(jobId);
    if (job === undefined || job.accountId !== account.id) {
      throw notFoundError(`Video job "${jobId}" not found`);
    }

    if (job.status !== 'cancelled') {
      job.abortController.abort();
      if (job.noiseClient !== null && job.noiseClient.isConnected()) {
        await job.noiseClient.deleteSession(job.id).catch(() => undefined);
      }
      job.status = 'cancelled';
      job.updatedAt = this.clock().toISOString();
      this.teardownActiveVideoJob(job);
      await this.notifyVideoJobUpdated(job);
    }

    return this.snapshotVideoJob(job);
  }

  /**
   * Executes a `vm_state`/`status`-aware live session fetch with
   * `Set-Cookie` rotation persistence and automatic single wake-then-retry when a microVM is
   * reported suspended/asleep.
   *
   * Distinctly classifies:
   * - HTTP 401 -> `status: 'session_expired'`, `sessionKind: 'cookie_expired'`
   * - Suspended VM -> wake ONCE -> re-fetch ONCE -> `ok` if woken, else `vmUnreachableAfterWake: true`
   * - Awake VM with valid `vm_id` + `endpoint_url` -> `status: 'ok'`, `sessionKind: 'vm_awake'`
   * - Blind 200 without `vm_id`/`endpoint_url` or transport/network failure -> `status: 'error'`
   */
  async pingSessionDetailed(account: AccountRecord): Promise<MuseSessionPingDetailedResult> {
    const startedAt = Date.now();
    const { account: routedAccount, route: resolvedEgress } =
      await this.resolveAccountForEgress(account, true);
    const route: 'direct' | 'proxy' = resolvedEgress.mode === 'direct' ? 'direct' : 'proxy';
    const proxyId = route === 'proxy' ? routedAccount.proxyId : null;

    let activeCookies = routedAccount.cookies;
    let outcome: MuseSessionFetchOutcome;
    let lastRoute: 'direct' | 'proxy' = route;
    let lastProxyId: string | null = proxyId;

    try {
      const firstFetch = await this.fetchSessionWithWarmup(
        routedAccount,
        activeCookies,
        this.pingTimeoutMs,
      );
      outcome = firstFetch.outcome;
      activeCookies = firstFetch.activeCookies;
      lastRoute = firstFetch.route;
      lastProxyId = firstFetch.proxyId;
    } catch (error: unknown) {
      if (isStationError(error)) {
        throw error;
      }
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const safeMessage = this.formatTransportFailureMessage(error, account, activeCookies);
      this.logger?.warn('Upstream session ping transport error', {
        operation: 'pingSession',
        accountId: account.id,
        route,
        proxyId,
        message: safeMessage,
      });
      return {
        status: 'error',
        sessionKind: 'transport_failure',
        message: safeMessage,
        latencyMs,
        route,
        proxyId,
      };
    }

    let wakeAttempted = false;
    if (outcome.kind === 'vm_suspended') {
      wakeAttempted = true;
      try {
        const wakeResult = await this.vmWakeProvider.wake(
          routedAccount,
          activeCookies,
          this.pingTimeoutMs,
        );
        if (wakeResult.rotatedCookies !== undefined) {
          activeCookies = wakeResult.rotatedCookies;
          await this.persistRotatedCookies(account.id, activeCookies);
        }
        if (wakeResult.cookieExpired === true) {
          return {
            status: 'session_expired',
            sessionKind: 'cookie_expired',
            wakeAttempted: true,
            message: scrubErrorText(
              wakeResult.message ?? 'Upstream session cookie expired during VM wake',
              this.redactor,
              activeCookies,
            ),
            latencyMs: Math.max(0, Date.now() - startedAt),
            route: lastRoute,
            proxyId: lastProxyId,
          };
        }
        if (!wakeResult.ok) {
          return {
            status: 'error',
            sessionKind: 'vm_suspended',
            wakeAttempted: true,
            vmUnreachableAfterWake: true,
            vmId: outcome.vmId,
            endpointUrl: outcome.endpointUrl,
            vmState: outcome.vmState,
            message: scrubErrorText(
              wakeResult.message ?? 'Upstream microVM remained unreachable after wake attempt',
              this.redactor,
              activeCookies,
            ),
            latencyMs: Math.max(0, Date.now() - startedAt),
            route: lastRoute,
            proxyId: lastProxyId,
          };
        }

        const retryFetch = await this.fetchSessionWithWarmup(
          routedAccount,
          activeCookies,
          this.pingTimeoutMs,
        );
        outcome = retryFetch.outcome;
        activeCookies = retryFetch.activeCookies;
        lastRoute = retryFetch.route;
        lastProxyId = retryFetch.proxyId;
      } catch (error: unknown) {
        if (isStationError(error)) {
          throw error;
        }
        const safeMessage = this.formatTransportFailureMessage(error, account, activeCookies);
        return {
          status: 'error',
          sessionKind: 'vm_suspended',
          wakeAttempted: true,
          vmUnreachableAfterWake: true,
          message: safeMessage,
          latencyMs: Math.max(0, Date.now() - startedAt),
          route: lastRoute,
          proxyId: lastProxyId,
        };
      }
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const vmUnreachableAfterWake =
      wakeAttempted && outcome.kind !== 'vm_awake' && outcome.kind !== 'cookie_expired';

    if (outcome.kind === 'vm_awake') {
      return {
        status: 'ok',
        sessionKind: 'vm_awake',
        vmId: outcome.vmId,
        endpointUrl: outcome.endpointUrl,
        vmState: outcome.vmState,
        ...(wakeAttempted ? { wakeAttempted: true } : {}),
        regionBlocked: outcome.regionBlocked,
        plan: outcome.plan,
        tokenCredit: outcome.tokenCredit,
        latencyMs,
        route: lastRoute,
        proxyId: lastProxyId,
      };
    }

    if (outcome.kind === 'cookie_expired') {
      return {
        status: 'session_expired',
        sessionKind: 'cookie_expired',
        ...(wakeAttempted ? { wakeAttempted: true } : {}),
        ...(outcome.message !== undefined ? { message: outcome.message } : {}),
        latencyMs,
        route: lastRoute,
        proxyId: lastProxyId,
      };
    }

    return {
      status: 'error',
      sessionKind: outcome.kind,
      ...(outcome.vmId !== null ? { vmId: outcome.vmId } : {}),
      ...(outcome.endpointUrl !== null ? { endpointUrl: outcome.endpointUrl } : {}),
      ...(outcome.vmState !== null ? { vmState: outcome.vmState } : {}),
      ...(wakeAttempted ? { wakeAttempted: true } : {}),
      ...(vmUnreachableAfterWake ? { vmUnreachableAfterWake: true } : {}),
      ...(outcome.regionBlocked ? { regionBlocked: true } : {}),
      message: vmUnreachableAfterWake
        ? `Upstream microVM remained unreachable after wake attempt (${outcome.message ?? outcome.kind})`
        : outcome.message ?? `Upstream session check failed (${outcome.kind})`,
      latencyMs,
      route: lastRoute,
      proxyId: lastProxyId,
    };
  }

  /** Implements {@link UpstreamClient.pingSession} returning a core {@link KeepAlivePingResult}. */
  async pingSession(account: AccountRecord): Promise<KeepAlivePingResult> {
    const detailed = await this.pingSessionDetailed(account);
    return {
      status: detailed.status,
      ...(detailed.message !== undefined ? { message: detailed.message } : {}),
      ...(detailed.latencyMs !== undefined ? { latencyMs: detailed.latencyMs } : {}),
    };
  }

  /**
   * Executes the full pre-RPC connection sequence:
   * 1. Live session fetch (with warmup retries & Set-Cookie persistence)
   * 2. If `cookie_expired` -> throw `session_expired` (never wake)
   * 3. If `vm_suspended` -> wake ONCE -> re-fetch session ONCE -> throw `vm_unreachable_after_wake` if still suspended
   * 4. `POST /api/hatch/token` (`{ vmAddress, vmName }`) -> derive Noise WSS URL
   * 5. Connect `MuseNoiseClient` (Noise_XX_25519_AESGCM_SHA256 handshake + `/chat/subscribe`).
   *    If WSS upgrade returns HTTP 502 (sleeping VM) and wake has NOT yet run -> wake ONCE,
   *    re-fetch session, mint fresh token, and retry WSS connect ONCE; if that still fails,
   *    throw `vm_unreachable_after_wake`.
   */
  private async openAuthenticatedNoiseSession(
    operation: UpstreamOperationName,
    account: AccountRecord,
  ): Promise<{
    readonly noiseClient: MuseNoiseClient;
    readonly activeCookies: AccountCookies;
    readonly vmId: string;
    readonly routedAccount: AccountRecord;
  }> {
    const { account: routedAccount } = await this.resolveAccountForEgress(account, true);
    let activeCookies = routedAccount.cookies;
    let wakeAttempted = false;

    let sessionFetch = await this.executeSessionFetchOrThrow(
      operation,
      routedAccount,
      activeCookies,
    );
    activeCookies = sessionFetch.activeCookies;
    let outcome = sessionFetch.outcome;

    if (outcome.kind === 'cookie_expired') {
      throw sessionExpiredError(outcome.message);
    }

    if (outcome.kind === 'vm_suspended') {
      wakeAttempted = true;
      activeCookies = await this.runVmWakeOrThrow(routedAccount, activeCookies);
      sessionFetch = await this.executeSessionFetchOrThrow(
        operation,
        routedAccount,
        activeCookies,
      );
      activeCookies = sessionFetch.activeCookies;
      outcome = sessionFetch.outcome;
      if (outcome.kind === 'cookie_expired') {
        throw sessionExpiredError(outcome.message);
      }
      if (outcome.kind !== 'vm_awake') {
        throw vmUnreachableAfterWakeError(
          `Upstream microVM remained ${outcome.vmState ?? outcome.kind} after wake attempt`,
        );
      }
    }

    if (outcome.kind !== 'vm_awake') {
      if (outcome.regionBlocked) {
        throw this.adapter.classifyNoiseError(451, outcome.message ?? 'region_blocked', activeCookies);
      }
      if (outcome.errorCode !== undefined && outcome.errorCode !== 'internal_error') {
        throw new StationError(
          outcome.errorCode,
          outcome.message ?? `Upstream session failed (${outcome.errorCode})`,
        );
      }
      throw this.createUpstreamError(outcome.message ?? `Upstream session failed (${outcome.kind})`);
    }

    if (outcome.vmId === null || outcome.endpointUrl === null) {
      throw this.createUpstreamError('Upstream session is missing required vm_id or endpoint_url');
    }

    for (let connectAttempt = 1; connectAttempt <= 2; connectAttempt += 1) {
      const currentVmId = outcome.vmId;
      const currentEndpointUrl = outcome.endpointUrl;
      if (currentVmId === null || currentEndpointUrl === null) {
        throw this.createUpstreamError('Upstream session is missing required vm_id or endpoint_url');
      }

      const tokenResult = await this.mintHatchToken(
        operation,
        routedAccount,
        activeCookies,
        currentEndpointUrl,
        currentVmId,
      );
      if (tokenResult.rotatedCookies !== undefined) {
        activeCookies = tokenResult.rotatedCookies;
      }

      const wsUrl = this.adapter.buildNoiseWebSocketUrl(
        currentVmId,
        tokenResult.token,
        tokenResult.notaryToken,
      );

      const noiseClient = this.createNoiseClient(routedAccount, wsUrl);
      try {
        await noiseClient.connect();
        return {
          noiseClient,
          activeCookies,
          vmId: currentVmId,
          routedAccount,
        };
      } catch (error: unknown) {
        noiseClient.close();
        if (isStationError(error)) {
          throw error;
        }
        if (error instanceof WebSocketUpgradeError) {
          if (error.statusCode === 401 || error.statusCode === 403) {
            throw sessionExpiredError(
              scrubErrorText(
                `Upstream VM rejected Noise WebSocket upgrade (HTTP ${error.statusCode})`,
                this.redactor,
                activeCookies,
              ),
            );
          }
          if (error.statusCode === 502) {
            if (!wakeAttempted && connectAttempt === 1) {
              wakeAttempted = true;
              this.logger?.info('Noise WSS upgrade returned HTTP 502 (sleeping VM); waking before single retry', {
                operation,
                accountId: routedAccount.id,
                vmId: currentVmId,
              });
              activeCookies = await this.runVmWakeOrThrow(routedAccount, activeCookies);
              const refreshed = await this.executeSessionFetchOrThrow(
                operation,
                routedAccount,
                activeCookies,
              );
              activeCookies = refreshed.activeCookies;
              outcome = refreshed.outcome;
              if (outcome.kind === 'cookie_expired') {
                throw sessionExpiredError(outcome.message);
              }
              if (outcome.kind !== 'vm_awake') {
                throw vmUnreachableAfterWakeError(
                  `Upstream microVM remained ${outcome.vmState ?? outcome.kind} after wake attempt`,
                );
              }
              continue;
            }
            throw vmUnreachableAfterWakeError(
              'Upstream microVM rejected Noise WebSocket (HTTP 502) even after wake attempt',
            );
          }
        }

        if (wakeAttempted) {
          const safe = this.formatTransportFailureMessage(error, routedAccount, activeCookies);
          throw vmUnreachableAfterWakeError(
            `Upstream microVM remained unreachable after wake attempt: ${safe}`,
          );
        }

        throw this.createUpstreamError(
          this.formatTransportFailureMessage(error, routedAccount, activeCookies),
        );
      }
    }

    throw vmUnreachableAfterWakeError('Upstream microVM remained unreachable after wake attempt');
  }

  private createNoiseClient(account: AccountRecord, wsUrl: string): MuseNoiseClient {
    return new MuseNoiseClient({
      wsUrl,
      headers: this.adapter.buildNoiseWebSocketHeaders(account),
      acceptLanguage: this.adapter.resolveAcceptLanguage(account),
      proxyId: account.proxyId,
      proxyRegistry: this.transport.getProxyRegistry(),
      tlsOptions: this.transport.getDefaultTlsOptions(),
      handshakeTimeoutMs: Math.min(this.requestTimeoutMs, 60_000),
      rpcTimeoutMs: this.requestTimeoutMs,
      handshakeSettleQuietMs: this.noiseHandshakeSettleQuietMs,
      handshakeSettleMaxMs: this.noiseHandshakeSettleMaxMs,
      historyPollIntervalMs: this.noiseHistoryPollIntervalMs,
      completionQuietTicks: this.noiseCompletionQuietTicks,
      silenceQuietTicks: this.noiseSilenceQuietTicks,
      mediaDebounceMs: this.noiseMediaDebounceMs,
      redactor: this.redactor,
      logger: this.logger,
    });
  }

  private async runVmWakeOrThrow(
    account: AccountRecord,
    cookies: AccountCookies,
  ): Promise<AccountCookies> {
    let activeCookies = cookies;
    const wakeResult = await this.vmWakeProvider.wake(
      account,
      activeCookies,
      this.requestTimeoutMs,
    );
    if (wakeResult.rotatedCookies !== undefined) {
      activeCookies = wakeResult.rotatedCookies;
      await this.persistRotatedCookies(account.id, activeCookies);
    }
    if (wakeResult.cookieExpired === true) {
      throw sessionExpiredError(
        scrubErrorText(
          wakeResult.message ?? 'Upstream session cookie expired during VM wake',
          this.redactor,
          activeCookies,
        ),
      );
    }
    if (!wakeResult.ok) {
      throw vmUnreachableAfterWakeError(
        scrubErrorText(
          wakeResult.message ?? 'Upstream microVM wake failed',
          this.redactor,
          activeCookies,
        ),
      );
    }
    return activeCookies;
  }

  private async executeSessionFetchOrThrow(
    operation: UpstreamOperationName,
    account: AccountRecord,
    cookies: AccountCookies,
  ): Promise<{
    readonly outcome: MuseSessionFetchOutcome;
    readonly activeCookies: AccountCookies;
    readonly route: 'direct' | 'proxy';
    readonly proxyId: string | null;
  }> {
    try {
      return await this.fetchSessionWithWarmup(account, cookies, this.requestTimeoutMs);
    } catch (error: unknown) {
      if (isStationError(error)) {
        throw error;
      }
      const safeMessage = this.formatTransportFailureMessage(error, account, cookies);
      this.logger?.warn('Upstream session fetch failed', {
        operation,
        accountId: account.id,
        proxyId: account.proxyId,
        message: safeMessage,
      });
      throw this.createUpstreamError(safeMessage);
    }
  }

  private async fetchSessionWithWarmup(
    account: AccountRecord,
    initialCookies: AccountCookies,
    timeoutMs: number,
  ): Promise<{
    readonly outcome: MuseSessionFetchOutcome;
    readonly activeCookies: AccountCookies;
    readonly route: 'direct' | 'proxy';
    readonly proxyId: string | null;
  }> {
    let activeCookies = initialCookies;
    let lastOutcome: MuseSessionFetchOutcome | null = null;
    let lastRoute: 'direct' | 'proxy' = account.proxyId === DEFAULT_PROXY_ID ? 'direct' : 'proxy';
    let lastProxyId: string | null = lastRoute === 'proxy' ? account.proxyId : null;

    for (let attempt = 1; attempt <= this.maxSessionRetries; attempt += 1) {
      const wireReq = this.adapter.buildSessionFetchRequest(activeCookies, true, account);
      const response = await this.executeHttpRequest(account, wireReq, timeoutMs);
      lastRoute = response.route;
      lastProxyId = response.proxyId;

      const parsed = this.adapter.parseSessionResponse(response, activeCookies);
      if (parsed.rotatedCookies !== undefined) {
        activeCookies = parsed.rotatedCookies;
        await this.persistRotatedCookies(account.id, activeCookies);
      }

      lastOutcome = parsed;

      // Retry ONLY while the VM is actively warming/provisioning.
      // Never retry HTTP 401 (cookie_expired), explicit vm_suspended (goes to wake),
      // region blocks, or hard transport errors.
      if (parsed.kind !== 'vm_warming' || attempt >= this.maxSessionRetries) {
        return {
          outcome: parsed,
          activeCookies,
          route: lastRoute,
          proxyId: lastProxyId,
        };
      }

      if (this.sessionRetryDelayMs > 0) {
        await this.sleep(this.sessionRetryDelayMs);
      }
    }

    return {
      outcome:
        lastOutcome ?? {
          kind: 'transport_failure',
          vmId: null,
          endpointUrl: null,
          vmState: null,
          status: null,
          regionBlocked: false,
          plan: null,
          tokenCredit: null,
          message: 'Session fetch exhausted warmup retries',
        },
      activeCookies,
      route: lastRoute,
      proxyId: lastProxyId,
    };
  }

  private async mintHatchToken(
    operation: UpstreamOperationName,
    account: AccountRecord,
    initialCookies: AccountCookies,
    vmAddress: string,
    vmName: string,
  ): Promise<MuseTokenMintResult> {
    let activeCookies = initialCookies;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= DEFAULT_MAX_TOKEN_RETRIES; attempt += 1) {
      const wireReq = this.adapter.buildTokenMintRequest(
        activeCookies,
        vmAddress,
        vmName,
        account,
      );
      let response: TransportResponse;
      try {
        response = await this.executeHttpRequest(account, wireReq, this.requestTimeoutMs);
      } catch (error: unknown) {
        if (isStationError(error)) {
          throw error;
        }
        lastError = error;
        if (attempt < DEFAULT_MAX_TOKEN_RETRIES && this.tokenRetryDelayMs > 0) {
          await this.sleep(this.tokenRetryDelayMs);
        }
        continue;
      }

      try {
        const result = this.adapter.parseTokenMintResponse(response, activeCookies);
        if (result.rotatedCookies !== undefined) {
          activeCookies = result.rotatedCookies;
          await this.persistRotatedCookies(account.id, activeCookies);
        }
        return {
          token: result.token,
          notaryToken: result.notaryToken,
          ...(result.rotatedCookies !== undefined ? { rotatedCookies: activeCookies } : {}),
        };
      } catch (error: unknown) {
        if (isStationError(error)) {
          if (
            error.errorCode === 'session_expired' ||
            error.errorCode === 'region_blocked' ||
            error.errorCode === 'upstream_policy_block' ||
            error.errorCode === 'insufficient_credits' ||
            error.errorCode === 'rate_limited'
          ) {
            throw error;
          }
        }
        lastError = error;
        if (attempt < DEFAULT_MAX_TOKEN_RETRIES && this.tokenRetryDelayMs > 0) {
          await this.sleep(this.tokenRetryDelayMs);
        }
      }
    }

    if (isStationError(lastError)) {
      throw lastError;
    }
    const safeMessage = this.formatTransportFailureMessage(lastError, account, activeCookies);
    this.logger?.warn('Upstream hatch token mint failed', {
      operation,
      accountId: account.id,
      message: safeMessage,
    });
    throw this.createUpstreamError(safeMessage);
  }

  private async executeHttpRequest(
    account: AccountRecord,
    wireReq: MuseWireRequest,
    timeoutMs: number,
  ): Promise<TransportResponse> {
    return this.transport.request({
      proxyId: account.proxyId,
      url: wireReq.url,
      method: wireReq.method,
      headers: wireReq.headers,
      body: wireReq.body,
      timeoutMs,
    });
  }

  private async persistRotatedCookies(accountId: string, cookies: AccountCookies): Promise<void> {
    if (this.onCookiesRotated === undefined) {
      return;
    }
    try {
      await this.onCookiesRotated(accountId, cookies);
    } catch (error: unknown) {
      this.logger?.warn('Failed to persist rotated upstream cookies', {
        accountId,
        message: this.redactor.redactString(error instanceof Error ? error.message : String(error)),
      });
    }
  }

  private startBackgroundVideoPolling(job: ActiveNoiseVideoJob, immediate = false): void {
    const startInterval = (): void => {
      if (job.closed || isTerminalStatus(job.status)) {
        return;
      }
      if (immediate) {
        void this.pollActiveVideoJobOnce(job, false).catch(() => undefined);
      }
      job.pollTimer = setInterval(() => {
        if (job.closed || isTerminalStatus(job.status)) {
          return;
        }
        void this.pollActiveVideoJobOnce(job, false).catch(() => undefined);
      }, this.noiseHistoryPollIntervalMs);
      job.pollTimer.unref();
    };

    const startDelayMs = immediate ? 0 : Math.max(20, this.noiseHistoryPollIntervalMs);
    job.pollStarterTimer = setTimeout(startInterval, startDelayMs);
    job.pollStarterTimer.unref();

    job.timeoutTimer = setTimeout(() => {
      if (job.closed || isTerminalStatus(job.status)) {
        return;
      }
      job.status = 'failed';
      job.errorCode = 'internal_error';
      job.errorMessage = `Video generation timed out after ${this.videoTimeoutMs / 1000}s`;
      job.updatedAt = this.clock().toISOString();
      this.teardownActiveVideoJob(job);
      void this.notifyVideoJobUpdated(job);
    }, this.videoTimeoutMs);
    job.timeoutTimer.unref();
  }

  private attachVideoJobNoiseClient(job: ActiveNoiseVideoJob, client: MuseNoiseClient): void {
    if (job.noiseClient !== null && job.noiseClient !== client) {
      job.noiseClient.close();
    }
    job.noiseClient = client;

    client.on('close', (info: { readonly code?: number; readonly reason?: string } | undefined) => {
      if (job.noiseClient === client) {
        job.noiseClient = null;
      }
      if (!job.closed && !isTerminalStatus(job.status)) {
        this.logger?.warn('Active video job Noise WebSocket closed; will re-bootstrap on next poll', {
          upstreamJobId: job.id,
          accountId: job.accountId,
          code: info?.code,
        });
      }
    });

    client.on('error', (err: Error) => {
      if (!job.closed && !isTerminalStatus(job.status)) {
        this.logger?.debug('Active video job Noise WebSocket error', {
          upstreamJobId: job.id,
          accountId: job.accountId,
          message: scrubErrorText(err.message, this.redactor, job.cookies),
        });
      }
    });
  }

  private dropVideoJobNoiseClient(job: ActiveNoiseVideoJob): void {
    if (job.noiseClient !== null) {
      const dead = job.noiseClient;
      job.noiseClient = null;
      dead.close();
    }
  }

  private isReconnectableSocketError(error: unknown, client: MuseNoiseClient | null): boolean {
    if (isStationError(error)) {
      return (
        error.errorCode === 'internal_error' ||
        error.errorCode === 'vm_unreachable_after_wake' ||
        error.errorCode === 'vm_suspended'
      );
    }
    if (client === null || !client.isConnected()) {
      return true;
    }
    const message = error instanceof Error ? error.message : String(error);
    return (
      /not connected/i.test(message) ||
      /websocket/i.test(message) ||
      /socket/i.test(message) ||
      /closed/i.test(message) ||
      /timed out/i.test(message) ||
      /econnreset|epipe|etimedout|econnrefused|ehostunreach|enetunreach|hang up/i.test(message)
    );
  }

  private reconnectVideoJobNoiseClient(job: ActiveNoiseVideoJob): Promise<MuseNoiseClient> {
    if (job.inFlightReconnect !== null) {
      return job.inFlightReconnect;
    }

    const run = async (): Promise<MuseNoiseClient> => {
      if (job.closed || job.abortController.signal.aborted || isTerminalStatus(job.status)) {
        throw new Error('Video job polling was aborted before reconnect.');
      }

      let currentAccount = job.account;
      if (this.getAccount !== undefined) {
        const refreshedAccount = await this.getAccount(job.accountId);
        if (refreshedAccount === null) {
          // Owning account was deleted: stop background polling without corrupting stored job status.
          this.teardownActiveVideoJob(job);
          throw notFoundError(`Owning account "${job.accountId}" no longer exists`);
        }
        currentAccount = refreshedAccount;
        job.account = refreshedAccount;
        job.cookies = refreshedAccount.cookies;
      }

      this.dropVideoJobNoiseClient(job);

      const { noiseClient, activeCookies, routedAccount } = await this.openAuthenticatedNoiseSession(
        'getVideoJob',
        currentAccount,
      );

      if (job.closed || job.abortController.signal.aborted || isTerminalStatus(job.status)) {
        noiseClient.close();
        throw new Error('Video job polling was aborted during reconnect.');
      }

      job.cookies = activeCookies;
      job.account = { ...routedAccount, cookies: activeCookies };
      job.consecutiveReconnectFailures = 0;
      job.nextReconnectAtMs = 0;
      this.attachVideoJobNoiseClient(job, noiseClient);

      this.logger?.info('Re-bootstrapped Noise WebSocket for active video job', {
        upstreamJobId: job.id,
        accountId: job.accountId,
      });

      return noiseClient;
    };

    const promise = run().finally(() => {
      if (job.inFlightReconnect === promise) {
        job.inFlightReconnect = null;
      }
    });
    job.inFlightReconnect = promise;
    return promise;
  }

  private async failActiveVideoJob(
    job: ActiveNoiseVideoJob,
    errorCode: StationErrorCode,
    rawMessage: string,
  ): Promise<void> {
    job.status = 'failed';
    job.errorCode = errorCode;
    job.errorMessage = scrubErrorText(rawMessage, this.redactor, job.cookies);
    job.updatedAt = this.clock().toISOString();
    if (job.noiseClient !== null && job.noiseClient.isConnected()) {
      await job.noiseClient.deleteSession(job.id).catch(() => undefined);
    }
    this.teardownActiveVideoJob(job);
    await this.notifyVideoJobUpdated(job);
  }

  private async handleVideoReconnectFailure(
    job: ActiveNoiseVideoJob,
    error: unknown,
    rethrowStationErrors: boolean,
  ): Promise<MuseWireVideoJob> {
    if (job.closed || isTerminalStatus(job.status)) {
      return this.snapshotVideoJob(job);
    }

    const normalized = this.normalizeNoiseOperationError(error, job.cookies);

    // Transient session_expired must NOT corrupt job status; preserve account keepAlive handling.
    if (normalized.errorCode === 'session_expired') {
      job.nextReconnectAtMs = Date.now() + this.videoReconnectBaseDelayMs;
      if (rethrowStationErrors) {
        throw normalized;
      }
      return this.snapshotVideoJob(job);
    }

    // Hard classified terminal upstream errors fail the job immediately.
    if (
      normalized.errorCode === 'region_blocked' ||
      normalized.errorCode === 'upstream_policy_block' ||
      normalized.errorCode === 'agent_no_media' ||
      normalized.errorCode === 'upstream_integrity_check_failed'
    ) {
      await this.failActiveVideoJob(job, normalized.errorCode, normalized.message);
      if (rethrowStationErrors) {
        throw normalized;
      }
      return this.snapshotVideoJob(job);
    }

    // Wake-once + retry-once budget was already exhausted inside openAuthenticatedNoiseSession.
    if (normalized.errorCode === 'vm_unreachable_after_wake') {
      this.logger?.warn('Video job reconnect exhausted VM wake budget; marking job failed', {
        upstreamJobId: job.id,
        accountId: job.accountId,
        errorCode: normalized.errorCode,
      });
      await this.failActiveVideoJob(job, 'vm_unreachable_after_wake', normalized.message);
      return this.snapshotVideoJob(job);
    }

    job.consecutiveReconnectFailures += 1;
    if (job.consecutiveReconnectFailures >= this.maxVideoReconnectAttempts) {
      this.logger?.warn('Video job reconnect exhausted retry budget; marking job failed', {
        upstreamJobId: job.id,
        accountId: job.accountId,
        attempts: job.consecutiveReconnectFailures,
        errorCode: normalized.errorCode,
      });
      await this.failActiveVideoJob(job, normalized.errorCode, normalized.message);
      return this.snapshotVideoJob(job);
    }

    const backoffMs =
      this.videoReconnectBaseDelayMs * Math.pow(2, job.consecutiveReconnectFailures - 1);
    job.nextReconnectAtMs = Date.now() + backoffMs;
    this.logger?.warn('Video job Noise reconnect failed transiently; scheduling retry', {
      upstreamJobId: job.id,
      accountId: job.accountId,
      attempt: job.consecutiveReconnectFailures,
      maxAttempts: this.maxVideoReconnectAttempts,
      backoffMs,
      errorCode: normalized.errorCode,
    });

    if (rethrowStationErrors) {
      throw normalized;
    }
    return this.snapshotVideoJob(job);
  }

  private pollActiveVideoJobOnce(
    job: ActiveNoiseVideoJob,
    rethrowStationErrors: boolean,
  ): Promise<MuseWireVideoJob> {
    if (job.inFlightPoll !== null) {
      return job.inFlightPoll;
    }

    const run = async (): Promise<MuseWireVideoJob> => {
      if (job.closed || isTerminalStatus(job.status)) {
        return this.snapshotVideoJob(job);
      }

      // Ensure we have a live Noise socket, re-bootstrapping if disconnected/dropped.
      if (job.noiseClient === null || !job.noiseClient.isConnected()) {
        if (job.consecutiveReconnectFailures > 0 && Date.now() < job.nextReconnectAtMs) {
          return this.snapshotVideoJob(job);
        }
        try {
          await this.reconnectVideoJobNoiseClient(job);
        } catch (reconnectErr: unknown) {
          return this.handleVideoReconnectFailure(job, reconnectErr, rethrowStationErrors);
        }
      }

      if (job.closed || isTerminalStatus(job.status) || job.noiseClient === null) {
        return this.snapshotVideoJob(job);
      }

      let snapshot: NoiseHistoryPollSnapshot;
      try {
        snapshot = await job.noiseClient.pollChatHistoryOnce(job.id, job.abortController.signal);
      } catch (error: unknown) {
        if (job.closed || isTerminalStatus(job.status)) {
          return this.snapshotVideoJob(job);
        }
        if (this.isReconnectableSocketError(error, job.noiseClient)) {
          this.dropVideoJobNoiseClient(job);
          try {
            const reconnected = await this.reconnectVideoJobNoiseClient(job);
            if (job.closed || isTerminalStatus(job.status)) {
              return this.snapshotVideoJob(job);
            }
            snapshot = await reconnected.pollChatHistoryOnce(job.id, job.abortController.signal);
          } catch (retryErr: unknown) {
            return this.handleVideoReconnectFailure(job, retryErr, rethrowStationErrors);
          }
        } else {
          const normalized = this.normalizeNoiseOperationError(error, job.cookies);
          if (rethrowStationErrors) {
            throw normalized;
          }
          return this.snapshotVideoJob(job);
        }
      }

      if (snapshot.status !== 200) {
        const classified = this.adapter.classifyNoiseError(
          snapshot.status,
          snapshot.rawBody,
          job.cookies,
        );
        if (classified.errorCode === 'session_expired') {
          // Transient session_expired must NOT corrupt job status.
          if (rethrowStationErrors) {
            throw classified;
          }
          return this.snapshotVideoJob(job);
        }
        if (
          classified.errorCode === 'region_blocked' ||
          classified.errorCode === 'upstream_policy_block' ||
          classified.errorCode === 'agent_no_media' ||
          classified.errorCode === 'upstream_integrity_check_failed'
        ) {
          await this.failActiveVideoJob(job, classified.errorCode, classified.message);
          if (rethrowStationErrors) {
            throw classified;
          }
          return this.snapshotVideoJob(job);
        }
        if (rethrowStationErrors) {
          throw classified;
        }
        return this.snapshotVideoJob(job);
      }

      if (snapshot.errorCode !== undefined || snapshot.errorMessage !== undefined) {
        const classified = this.adapter.classifyNoiseError(
          502,
          JSON.stringify({
            error: {
              code: snapshot.errorCode,
              message: snapshot.errorMessage ?? 'Upstream video generation failed',
            },
          }),
          job.cookies,
        );
        await this.failActiveVideoJob(job, classified.errorCode, classified.message);
        return this.snapshotVideoJob(job);
      }

      const videoPresentation = this.findVideoPresentation(snapshot.presentations);
      if (videoPresentation !== null) {
        const loc = extractVideoLocation(videoPresentation);
        let resolvedUrl: string | null;
        try {
          if (job.noiseClient === null || !job.noiseClient.isConnected()) {
            await this.reconnectVideoJobNoiseClient(job);
          }
          if (job.noiseClient === null) {
            throw new Error('Upstream socket is not connected.');
          }
          resolvedUrl = await this.resolveMediaUrl(
            job.account,
            job.noiseClient,
            'vid',
            loc.path,
            loc.url,
            loc.mimeType,
            job.abortController.signal,
          );
        } catch (readErr: unknown) {
          if (job.closed || isTerminalStatus(job.status)) {
            return this.snapshotVideoJob(job);
          }
          if (this.isReconnectableSocketError(readErr, job.noiseClient)) {
            this.dropVideoJobNoiseClient(job);
            try {
              const reconnected = await this.reconnectVideoJobNoiseClient(job);
              if (job.closed || isTerminalStatus(job.status)) {
                return this.snapshotVideoJob(job);
              }
              resolvedUrl = await this.resolveMediaUrl(
                job.account,
                reconnected,
                'vid',
                loc.path,
                loc.url,
                loc.mimeType,
                job.abortController.signal,
              );
            } catch (retryReadErr: unknown) {
              return this.handleVideoReconnectFailure(job, retryReadErr, rethrowStationErrors);
            }
          } else {
            const normalized = this.normalizeNoiseOperationError(readErr, job.cookies);
            if (rethrowStationErrors) {
              throw normalized;
            }
            return this.snapshotVideoJob(job);
          }
        }
        if (resolvedUrl === null) {
          const noMediaErr = agentNoMediaError('Upstream completed video job without media output');
          await this.failActiveVideoJob(job, noMediaErr.errorCode, noMediaErr.message);
          if (rethrowStationErrors) {
            throw noMediaErr;
          }
          return this.snapshotVideoJob(job);
        }

        const fileRef =
          loc.path !== null ? loc.path.replace(/^sandbox:\/\//, '') : `vid_${job.id}`;
        job.status = 'completed';
        job.videoUrl = resolvedUrl;
        job.output = {
          videoUrl: resolvedUrl,
          fileRef,
          urls: [resolvedUrl],
        };
        job.updatedAt = this.clock().toISOString();
        if (job.noiseClient !== null && job.noiseClient.isConnected()) {
          await job.noiseClient.deleteSession(job.id).catch(() => undefined);
        }
        this.teardownActiveVideoJob(job);
        await this.notifyVideoJobUpdated(job);
        return this.snapshotVideoJob(job);
      }

      if (snapshot.isAssistantCompleted && !snapshot.hasActiveToolTask) {
        const classified = this.adapter.classifyNoMediaText('video', snapshot.text, job.cookies);
        if (classified.errorCode !== 'agent_no_media') {
          await this.failActiveVideoJob(job, classified.errorCode, classified.message);
          return this.snapshotVideoJob(job);
        }

        const nowDate = this.clock();
        const nowMs = nowDate.getTime();
        const elapsedMs = nowMs - job.graceOriginAtMs;
        const isNewSighting =
          job.noMediaFirstSeenAtMs === null || job.noMediaText !== snapshot.text;

        if (isNewSighting) {
          job.noMediaFirstSeenAtMs = nowMs;
          job.noMediaText = snapshot.text;
          this.logger?.debug(
            'Video job received completed assistant text without media; waiting within no-media grace window',
            {
              upstreamJobId: job.id,
              accountId: job.accountId,
              elapsedMs,
              videoNoMediaGraceMs: this.videoNoMediaGraceMs,
            },
          );
        } else if (elapsedMs >= this.videoNoMediaGraceMs) {
          await this.failActiveVideoJob(job, classified.errorCode, classified.message);
          return this.snapshotVideoJob(job);
        }

        if (job.status !== 'in_progress') {
          job.status = 'in_progress';
          job.updatedAt = nowDate.toISOString();
          await this.notifyVideoJobUpdated(job);
        }
        return this.snapshotVideoJob(job);
      }

      if (snapshot.hasActiveToolTask) {
        job.noMediaFirstSeenAtMs = null;
        job.noMediaText = null;
        job.status = 'in_progress';
        job.updatedAt = this.clock().toISOString();
        await this.notifyVideoJobUpdated(job);
      }

      return this.snapshotVideoJob(job);
    };

    const promise = run().finally(() => {
      if (job.inFlightPoll === promise) {
        job.inFlightPoll = null;
      }
    });
    job.inFlightPoll = promise;
    return promise;
  }

  private findVideoPresentation(
    presentations: readonly NoisePresentation[],
  ): NoisePresentation | null {
    for (const pres of presentations) {
      if (pres.kind === 'video' || (pres.videos !== undefined && pres.videos.length > 0)) {
        return pres;
      }
    }
    return null;
  }

  private resolveAccountEgressSync(account: AccountRecord): {
    readonly account: AccountRecord;
    readonly route: ResolvedEgressRoute;
  } {
    const route = this.egressRouter.resolveRoute(account);
    const routedAccount =
      route.proxyId === account.proxyId ? account : { ...account, proxyId: route.proxyId };
    return { account: routedAccount, route };
  }

  private async resolveAccountForEgress(
    account: AccountRecord,
    checkHealth: boolean,
  ): Promise<{
    readonly account: AccountRecord;
    readonly route: ResolvedEgressRoute;
  }> {
    const route = checkHealth
      ? await this.egressRouter.resolveAndCheckHealth(account)
      : this.egressRouter.resolveRoute(account);
    const routedAccount =
      route.proxyId === account.proxyId ? account : { ...account, proxyId: route.proxyId };
    return { account: routedAccount, route };
  }

  private isSameOriginUrl(rawUrl: string): boolean {
    try {
      return new URL(rawUrl).origin === new URL(this.adapter.baseUrl).origin;
    } catch {
      return false;
    }
  }

  private async downloadCdnMedia(
    account: AccountRecord,
    mediaUrl: string,
    prefix: 'img' | 'vid',
    fallbackMimeType: string,
  ): Promise<string> {
    if (this.mediaStore === undefined) {
      return mediaUrl;
    }
    const headers = this.adapter.buildMediaDownloadHeaders(
      account.cookies,
      this.isSameOriginUrl(mediaUrl),
      account,
    );
    let response: TransportResponse;
    try {
      response = await this.transport.request({
        proxyId: account.proxyId,
        url: mediaUrl,
        method: 'GET',
        headers,
        timeoutMs: this.requestTimeoutMs,
      });
    } catch (error: unknown) {
      if (isStationError(error)) {
        throw error;
      }
      throw this.createUpstreamError(this.formatTransportFailureMessage(error, account));
    }

    if (response.statusCode < 200 || response.statusCode >= 300 || response.body.length === 0) {
      throw this.createUpstreamError(
        `Upstream media CDN download failed with HTTP ${response.statusCode}`,
      );
    }

    const rawContentType = response.headers['content-type'];
    const headerType = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
    const mimeType =
      typeof headerType === 'string' && headerType.trim().length > 0
        ? (headerType.split(';')[0]?.trim() ?? fallbackMimeType)
        : fallbackMimeType;

    const stored = await this.mediaStore.save(prefix, response.body, mimeType);
    const base = this.getMediaBaseUrl?.().replace(/\/+$/, '');
    return base !== undefined && base.length > 0
      ? `${base}/v1/media/${encodeURIComponent(stored.filename)}`
      : `/v1/media/${encodeURIComponent(stored.filename)}`;
  }

  private async resolveMediaUrl(
    account: AccountRecord,
    noiseClient: MuseNoiseClient,
    prefix: 'img' | 'vid',
    filePath: string | null,
    directUrl: string | null,
    mimeType: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (filePath !== null && isHttpUrl(filePath)) {
      return this.mediaStore !== undefined
        ? this.downloadCdnMedia(account, filePath, prefix, mimeType)
        : filePath;
    }

    if (filePath !== null && filePath.length > 0) {
      const bytes = await noiseClient.readFile(filePath, undefined, signal);
      if (this.mediaStore !== undefined) {
        const stored = await this.mediaStore.save(prefix, bytes, mimeType);
        const base = this.getMediaBaseUrl?.().replace(/\/+$/, '');
        return base !== undefined && base.length > 0
          ? `${base}/v1/media/${encodeURIComponent(stored.filename)}`
          : `/v1/media/${encodeURIComponent(stored.filename)}`;
      }
      if (directUrl !== null && directUrl.length > 0) {
        return directUrl;
      }
      return `data:${mimeType};base64,${bytes.toString('base64')}`;
    }

    if (directUrl !== null && directUrl.length > 0) {
      if (this.mediaStore !== undefined && isHttpUrl(directUrl)) {
        return this.downloadCdnMedia(account, directUrl, prefix, mimeType);
      }
      return directUrl;
    }

    return null;
  }

  private teardownActiveVideoJob(job: ActiveNoiseVideoJob): void {
    job.closed = true;
    if (job.pollStarterTimer !== null) {
      clearTimeout(job.pollStarterTimer);
      job.pollStarterTimer = null;
    }
    if (job.pollTimer !== null) {
      clearInterval(job.pollTimer);
      job.pollTimer = null;
    }
    if (job.timeoutTimer !== null) {
      clearTimeout(job.timeoutTimer);
      job.timeoutTimer = null;
    }
    if (job.noiseClient !== null) {
      const client = job.noiseClient;
      job.noiseClient = null;
      client.close();
    }
  }

  private snapshotVideoJob(job: ActiveNoiseVideoJob): MuseWireVideoJob {
    return {
      id: job.id,
      object: 'video.job',
      model: job.model,
      status: job.status,
      prompt: job.prompt,
      accountId: job.accountId,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      ...(job.videoUrl !== undefined ? { videoUrl: job.videoUrl } : {}),
      ...(job.output !== undefined ? { output: job.output } : {}),
      ...(job.errorCode !== undefined ? { errorCode: job.errorCode } : {}),
      ...(job.errorMessage !== undefined ? { errorMessage: job.errorMessage } : {}),
    };
  }

  private async notifyVideoJobUpdated(job: ActiveNoiseVideoJob): Promise<void> {
    if (this.onVideoJobUpdated === undefined) {
      return;
    }
    try {
      await this.onVideoJobUpdated(this.snapshotVideoJob(job));
    } catch (error: unknown) {
      this.logger?.debug('Video job background update listener failed', {
        jobId: job.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private normalizeNoiseOperationError(error: unknown, cookies: AccountCookies): StationError {
    if (isStationError(error)) {
      return error;
    }
    if (error instanceof WebSocketUpgradeError) {
      return this.adapter.classifyNoiseError(
        error.statusCode,
        error.responseBody.length > 0 ? error.responseBody : error.message,
        cookies,
      );
    }
    const raw = error instanceof Error ? error.message : String(error);
    return this.createUpstreamError(scrubErrorText(raw, this.redactor, cookies));
  }

  private createUpstreamError(message: string): StationError {
    return new StationError('internal_error', message, {
      statusCode: 502,
      errorType: 'upstream_error',
    });
  }

  private formatTransportFailureMessage(
    error: unknown,
    account: AccountRecord,
    cookies: AccountCookies = account.cookies,
  ): string {
    const rawMessage =
      error instanceof ProxyTransportError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    return scrubErrorText(rawMessage, this.redactor, cookies);
  }
}
