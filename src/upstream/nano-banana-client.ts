import { execFile } from 'node:child_process';

import {
  DEFAULT_NANO_BANANA_BRIDGE_URL,
  DEFAULT_NANO_BANANA_HEALTH_TIMEOUT_MS,
  DEFAULT_NANO_BANANA_TIMEOUT_MS,
} from '../config.ts';
import {
  StationError,
  agentNoMediaError,
  isStationError,
  rateLimitedError,
  sessionExpiredError,
  validationError,
} from '../errors/station-error.ts';
import { SecretRedactor, type StationLogger } from '../logger.ts';
import type { MediaStore } from '../storage/media-store.ts';
import {
  MODEL_NANO_BANANA,
  type UpstreamImageItem,
  type UpstreamImageRequest,
  type UpstreamImageResponse,
} from './upstream-client.ts';

const BRIDGE_IMAGE_GENERATIONS_PATH = '/v1/images/generations';
const BRIDGE_HEALTH_PATH = '/health';
const BRIDGE_MODEL_ID = 'gemini-web';
const OUTPUT_DOWNLOAD_TIMEOUT_MS = 30_000;
const DEFAULT_FIREFOX_CHECK_CACHE_MS = 30_000;
const FIREFOX_CHECK_TIMEOUT_MS = 5_000;

/** Live availability and daily allowance metadata reported by the Nano Banana 8200 bridge. */
export interface NanoBananaStatus {
  readonly available: boolean;
  readonly reachable: boolean;
  readonly cookieConfigured: boolean;
  readonly clientReady: boolean;
  readonly generationsToday: number | null;
  readonly dailyCap: number | null;
  readonly remainingToday: number | null;
  readonly provider: string | null;
  readonly backend: string | null;
  /** Whether a local firefox.exe process is running; null when the check itself failed. */
  readonly firefoxRunning: boolean | null;
  /** ISO timestamp of the last real generation that returned an image, if any this run. */
  readonly lastGenerationSuccessAt: string | null;
  /** ISO timestamp of the last real generation failure, if any this run. */
  readonly lastGenerationFailureAt: string | null;
  /** Redacted message of the last real generation failure. */
  readonly lastGenerationError?: string;
  /** Machine-readable reason when available is false (e.g. firefox_not_running). */
  readonly unavailableReason?: string;
  readonly error?: string;
}

/**
 * Checks whether the local Firefox process holding the Gemini web session is
 * running. Resolves null when the check itself cannot be performed.
 */
export type FirefoxProcessChecker = () => Promise<boolean | null>;

/** Provider interface for Nano Banana image generation and quota/health inspection. */
export interface NanoBananaProvider {
  getStatus(signal?: AbortSignal): Promise<NanoBananaStatus>;
  generateImage(
    request: UpstreamImageRequest,
    signal?: AbortSignal,
  ): Promise<UpstreamImageResponse>;
}

/** Configuration options for {@link HttpNanoBananaClient}. */
export interface HttpNanoBananaClientOptions {
  readonly bridgeUrl?: string;
  readonly mediaStore?: MediaStore;
  readonly getMediaBaseUrl?: () => string;
  readonly requestTimeoutMs?: number;
  readonly healthTimeoutMs?: number;
  readonly logger?: StationLogger;
  readonly redactor?: SecretRedactor;
  readonly clock?: () => Date;
  readonly firefoxProcessChecker?: FirefoxProcessChecker;
  readonly firefoxCheckCacheMs?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatePositiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
  return value;
}

function combineTimeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (signal === undefined) {
    return timeoutSignal;
  }
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort();
  };
  if (signal.aborted || timeoutSignal.aborted) {
    controller.abort();
  }
  signal.addEventListener('abort', abort, { once: true });
  timeoutSignal.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

function isTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.message.toLowerCase().includes('timed out'))
  );
}

function readOptionalFiniteInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

function readOptionalNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeMimeType(rawHeader: string | null): string {
  const base = rawHeader?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base.startsWith('image/')) {
    return base;
  }
  return 'image/png';
}

/** Default Firefox liveness probe via tasklist (Windows VPS); null elsewhere/on error. */
function defaultFirefoxProcessChecker(): Promise<boolean | null> {
  if (process.platform !== 'win32') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    execFile(
      'tasklist',
      ['/FI', 'IMAGENAME eq firefox.exe', '/FO', 'CSV', '/NH'],
      { timeout: FIREFOX_CHECK_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        if (error !== null && stdout.trim().length === 0) {
          resolve(null);
          return;
        }
        resolve(/"firefox\.exe"/i.test(stdout));
      },
    );
  });
}

/** Human-readable explanation paired with each machine-readable unavailableReason. */
const UNAVAILABLE_REASON_MESSAGES: Readonly<Record<string, string>> = {
  bridge_unreachable: 'Nano Banana bridge (8200) is unreachable',
  bridge_status_not_ok: 'Nano Banana bridge health status is not ok',
  cookie_not_configured: 'Nano Banana bridge has no Firefox session cookie configured',
  client_not_ready: 'Nano Banana bridge client is not ready',
  daily_quota_exhausted: 'Nano Banana daily generation quota is exhausted',
  firefox_not_running:
    'Firefox is not running, so the Gemini web session cannot be verified (bridge health alone is stale)',
  firefox_check_failed:
    'Could not verify whether Firefox is running, so the Gemini web session is unconfirmed',
  last_generation_failed:
    'Last real Nano Banana generation failed with a session/upstream error and none has succeeded since',
};

/**
 * HTTP client forwarding `nano-banana` image generation and health/quota checks to the local
 * Gemini Web bridge (`127.0.0.1:8200`), which uses the Firefox-held web session without API keys.
 */
export class HttpNanoBananaClient implements NanoBananaProvider {
  private readonly bridgeUrl: string;
  private readonly mediaStore: MediaStore | undefined;
  private readonly getMediaBaseUrl: (() => string) | undefined;
  private readonly requestTimeoutMs: number;
  private readonly healthTimeoutMs: number;
  private readonly logger: StationLogger | undefined;
  private readonly redactor: SecretRedactor;
  private readonly clock: () => Date;
  private readonly firefoxProcessChecker: FirefoxProcessChecker;
  private readonly firefoxCheckCacheMs: number;
  private firefoxCheckCache: { readonly checkedAtMs: number; readonly value: boolean | null } | null =
    null;
  private generationSeq = 0;
  private lastGenerationSuccessAtMs: number | null = null;
  private lastGenerationSuccessSeq = 0;
  private lastGenerationFailureAtMs: number | null = null;
  private lastGenerationFailureSeq = 0;
  private lastGenerationFailureBlocking = false;
  private lastGenerationError: string | null = null;

  constructor(options: HttpNanoBananaClientOptions = {}) {
    this.bridgeUrl = (options.bridgeUrl ?? DEFAULT_NANO_BANANA_BRIDGE_URL).replace(/\/+$/, '');
    this.mediaStore = options.mediaStore;
    this.getMediaBaseUrl = options.getMediaBaseUrl;
    this.requestTimeoutMs = validatePositiveInt(
      'requestTimeoutMs',
      options.requestTimeoutMs ?? DEFAULT_NANO_BANANA_TIMEOUT_MS,
    );
    this.healthTimeoutMs = validatePositiveInt(
      'healthTimeoutMs',
      options.healthTimeoutMs ?? DEFAULT_NANO_BANANA_HEALTH_TIMEOUT_MS,
    );
    this.logger = options.logger;
    this.redactor = options.redactor ?? options.logger?.redactor ?? new SecretRedactor();
    this.clock = options.clock ?? (() => new Date());
    this.firefoxProcessChecker =
      options.firefoxProcessChecker ?? defaultFirefoxProcessChecker;
    this.firefoxCheckCacheMs =
      options.firefoxCheckCacheMs ?? DEFAULT_FIREFOX_CHECK_CACHE_MS;
  }

  /** Cached (~30s) Firefox process check so status polls stay cheap. */
  private async checkFirefoxRunning(): Promise<boolean | null> {
    const nowMs = Date.now();
    if (
      this.firefoxCheckCache !== null &&
      nowMs - this.firefoxCheckCache.checkedAtMs < this.firefoxCheckCacheMs
    ) {
      return this.firefoxCheckCache.value;
    }
    let value: boolean | null;
    try {
      value = await this.firefoxProcessChecker();
    } catch {
      value = null;
    }
    this.firefoxCheckCache = { checkedAtMs: nowMs, value };
    return value;
  }

  /** True when a session/upstream generation failure is newer than the last success. */
  private hasBlockingGenerationFailure(): boolean {
    return (
      this.lastGenerationFailureBlocking &&
      this.lastGenerationFailureSeq > this.lastGenerationSuccessSeq
    );
  }

  /** Session evidence fields shared by every status projection. */
  private sessionEvidence(firefoxRunning: boolean | null): {
    readonly firefoxRunning: boolean | null;
    readonly lastGenerationSuccessAt: string | null;
    readonly lastGenerationFailureAt: string | null;
    readonly lastGenerationError?: string;
  } {
    return {
      firefoxRunning,
      lastGenerationSuccessAt:
        this.lastGenerationSuccessAtMs === null
          ? null
          : new Date(this.lastGenerationSuccessAtMs).toISOString(),
      lastGenerationFailureAt:
        this.lastGenerationFailureAtMs === null
          ? null
          : new Date(this.lastGenerationFailureAtMs).toISOString(),
      ...(this.lastGenerationError !== null
        ? { lastGenerationError: this.lastGenerationError }
        : {}),
    };
  }

  /** Unavailable status for bridge-unreachable style failures, with session evidence. */
  private buildUnavailableStatus(
    firefoxRunning: boolean | null,
    reason: string,
    errorMessage?: string,
  ): NanoBananaStatus {
    return {
      available: false,
      reachable: false,
      cookieConfigured: false,
      clientReady: false,
      generationsToday: null,
      dailyCap: null,
      remainingToday: null,
      provider: null,
      backend: null,
      ...this.sessionEvidence(firefoxRunning),
      unavailableReason: reason,
      error: errorMessage ?? UNAVAILABLE_REASON_MESSAGES[reason] ?? reason,
    };
  }

  /**
   * Probes `GET /health` on the local 8200 bridge and surfaces remaining daily
   * quota. Bridge health alone is NOT trusted: available also requires a
   * running local Firefox process (cached tasklist check) and no blocking
   * (session/upstream) generation failure since the last real success.
   */
  async getStatus(signal?: AbortSignal): Promise<NanoBananaStatus> {
    const firefoxRunning = await this.checkFirefoxRunning();
    try {
      const response = await fetch(`${this.bridgeUrl}${BRIDGE_HEALTH_PATH}`, {
        method: 'GET',
        signal: combineTimeoutSignal(this.healthTimeoutMs, signal),
      });
      const rawText = await response.text();
      if (!response.ok) {
        return this.buildUnavailableStatus(
          firefoxRunning,
          'bridge_unreachable',
          this.redactor.redactString(`Nano Banana bridge returned HTTP ${response.status}`),
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return this.buildUnavailableStatus(
          firefoxRunning,
          'bridge_unreachable',
          'Nano Banana bridge returned invalid JSON on /health',
        );
      }

      if (!isPlainRecord(parsed)) {
        return this.buildUnavailableStatus(
          firefoxRunning,
          'bridge_unreachable',
          'Nano Banana bridge returned non-object /health payload',
        );
      }

      const statusText = readOptionalNonEmptyString(parsed['status']);
      const cookieConfigured = parsed['cookie_configured'] === true;
      const clientReady = parsed['client_ready'] === true;
      const generationsToday = readOptionalFiniteInteger(parsed['generations_today']);
      const dailyCap = readOptionalFiniteInteger(parsed['daily_cap']);
      const remainingToday =
        generationsToday !== null && dailyCap !== null
          ? Math.max(0, dailyCap - generationsToday)
          : null;
      const provider = readOptionalNonEmptyString(parsed['provider']);
      const backend = readOptionalNonEmptyString(parsed['backend']);
      const quotaAvailable = remainingToday === null || remainingToday > 0;
      let unavailableReason: string | undefined;
      if (statusText !== 'ok') {
        unavailableReason = 'bridge_status_not_ok';
      } else if (!cookieConfigured) {
        unavailableReason = 'cookie_not_configured';
      } else if (!clientReady) {
        unavailableReason = 'client_not_ready';
      } else if (!quotaAvailable) {
        unavailableReason = 'daily_quota_exhausted';
      } else if (firefoxRunning === false) {
        unavailableReason = 'firefox_not_running';
      } else if (firefoxRunning === null) {
        unavailableReason = 'firefox_check_failed';
      } else if (this.hasBlockingGenerationFailure()) {
        unavailableReason = 'last_generation_failed';
      }

      return {
        available: unavailableReason === undefined,
        reachable: true,
        cookieConfigured,
        clientReady,
        generationsToday,
        dailyCap,
        remainingToday,
        provider,
        backend,
        ...this.sessionEvidence(firefoxRunning),
        ...(unavailableReason !== undefined
          ? {
              unavailableReason,
              error:
                unavailableReason === 'last_generation_failed' &&
                this.lastGenerationError !== null
                  ? this.lastGenerationError
                  : (UNAVAILABLE_REASON_MESSAGES[unavailableReason] ?? unavailableReason),
            }
          : {}),
      };
    } catch (error: unknown) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      return this.buildUnavailableStatus(
        firefoxRunning,
        'bridge_unreachable',
        this.redactor.redactString(rawMessage),
      );
    }
  }

  /**
   * Submits an image generation request to the local 8200 bridge and stores
   * outputs in `MediaStore`, recording real success/failure evidence that
   * getStatus() uses instead of trusting stale bridge health alone.
   */
  async generateImage(
    request: UpstreamImageRequest,
    signal?: AbortSignal,
  ): Promise<UpstreamImageResponse> {
    try {
      const result = await this.generateImageInternal(request, signal);
      this.generationSeq += 1;
      this.lastGenerationSuccessSeq = this.generationSeq;
      this.lastGenerationSuccessAtMs = this.clock().getTime();
      return result;
    } catch (error: unknown) {
      if (signal?.aborted !== true) {
        this.generationSeq += 1;
        this.lastGenerationFailureSeq = this.generationSeq;
        this.lastGenerationFailureAtMs = this.clock().getTime();
        // Session-expired and bridge/upstream (internal) failures mean the
        // session cannot be trusted until a real generation succeeds again.
        // Validation, quota and no-media outcomes do not block availability.
        this.lastGenerationFailureBlocking =
          isStationError(error) &&
          (error.errorCode === 'session_expired' || error.errorCode === 'internal_error');
        const rawMessage = error instanceof Error ? error.message : String(error);
        this.lastGenerationError = this.redactor
          .redactString(rawMessage)
          .slice(0, 300);
      }
      throw error;
    }
  }

  private async generateImageInternal(
    request: UpstreamImageRequest,
    signal?: AbortSignal,
  ): Promise<UpstreamImageResponse> {
    const payload: Record<string, unknown> = {
      prompt: request.prompt,
      model: BRIDGE_MODEL_ID,
      n: request.n ?? 1,
    };
    if (request.size !== undefined) {
      payload['size'] = request.size;
    }
    if (request.aspectRatio !== undefined) {
      payload['aspect_ratio'] = request.aspectRatio;
    }
    if (request.imageUrls !== undefined && request.imageUrls.length > 0) {
      payload['image_urls'] = request.imageUrls;
    }

    let response: Response;
    try {
      response = await fetch(`${this.bridgeUrl}${BRIDGE_IMAGE_GENERATIONS_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: combineTimeoutSignal(this.requestTimeoutMs, signal),
      });
    } catch (error: unknown) {
      if (signal?.aborted === true) {
        throw error;
      }
      if (isTimeoutError(error)) {
        throw new StationError(
          'internal_error',
          `Nano Banana bridge at ${this.bridgeUrl} timed out after ${Math.round(this.requestTimeoutMs / 1000)}s`,
          { statusCode: 502, errorType: 'upstream_error', cause: error },
        );
      }
      const message = this.redactor.redactString(
        error instanceof Error ? error.message : String(error),
      );
      throw new StationError(
        'internal_error',
        `Nano Banana bridge at ${this.bridgeUrl} is unreachable: ${message}`,
        { statusCode: 502, errorType: 'upstream_error', cause: error },
      );
    }

    const rawText = await response.text();
    let parsed: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      throw this.mapBridgeError(response.status, parsed, rawText);
    }

    if (!isPlainRecord(parsed) || !Array.isArray(parsed['data'])) {
      throw agentNoMediaError('Nano Banana bridge returned an invalid image payload');
    }

    const items: UpstreamImageItem[] = [];
    for (const entry of parsed['data']) {
      if (!isPlainRecord(entry)) {
        continue;
      }
      const sourceUrl = readOptionalNonEmptyString(entry['url']);
      if (sourceUrl === null) {
        continue;
      }
      const resolvedUrl = await this.persistBridgeImage(sourceUrl, signal);
      items.push({
        url: resolvedUrl,
        revisedPrompt: request.prompt,
      });
    }

    if (items.length === 0) {
      throw agentNoMediaError('Nano Banana bridge returned no image URLs');
    }

    const created =
      readOptionalFiniteInteger(parsed['created']) ??
      Math.floor(this.clock().getTime() / 1000);

    return {
      created,
      model: MODEL_NANO_BANANA,
      data: items,
    };
  }

  private mapBridgeError(status: number, parsed: unknown, rawText: string): StationError {
    let errorMessage = '';
    let errorType = '';
    if (isPlainRecord(parsed) && isPlainRecord(parsed['error'])) {
      errorMessage = readOptionalNonEmptyString(parsed['error']['message']) ?? '';
      errorType = readOptionalNonEmptyString(parsed['error']['type']) ?? '';
    }
    const safeMessage = this.redactor.redactString(
      errorMessage || rawText.slice(0, 300) || `Nano Banana bridge error (HTTP ${status})`,
    );

    if (status === 429 || errorType === 'daily_cap') {
      return rateLimitedError(safeMessage);
    }
    if (errorType === 'no_cookie') {
      return sessionExpiredError(safeMessage);
    }
    if (errorType === 'no_image') {
      return agentNoMediaError(safeMessage);
    }
    if (status === 400 || errorType === 'invalid_request') {
      return validationError(safeMessage);
    }
    return new StationError('internal_error', safeMessage, {
      statusCode: 502,
      errorType: 'upstream_error',
    });
  }

  private async persistBridgeImage(
    sourceUrl: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (this.mediaStore === undefined) {
      return sourceUrl;
    }

    let response: Response;
    try {
      response = await fetch(sourceUrl, {
        method: 'GET',
        signal: combineTimeoutSignal(OUTPUT_DOWNLOAD_TIMEOUT_MS, signal),
      });
    } catch (error: unknown) {
      if (isStationError(error) || signal?.aborted === true) {
        throw error;
      }
      const message = this.redactor.redactString(
        error instanceof Error ? error.message : String(error),
      );
      throw new StationError(
        'internal_error',
        `Failed to fetch Nano Banana output image from bridge: ${message}`,
        { statusCode: 502, errorType: 'upstream_error', cause: error },
      );
    }

    if (!response.ok) {
      throw new StationError(
        'internal_error',
        `Failed to fetch Nano Banana output image from bridge (HTTP ${response.status})`,
        { statusCode: 502, errorType: 'upstream_error' },
      );
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0) {
      throw agentNoMediaError('Nano Banana bridge returned an empty image file');
    }

    const mimeType = normalizeMimeType(response.headers.get('content-type'));
    const stored = await this.mediaStore.save('nanobanana', bytes, mimeType);
    const base = this.getMediaBaseUrl?.().replace(/\/+$/, '');
    this.logger?.debug('Persisted Nano Banana output image into MediaStore', {
      filename: stored.filename,
      byteLength: stored.byteLength,
    });
    return base !== undefined && base.length > 0
      ? `${base}/v1/media/${encodeURIComponent(stored.filename)}`
      : `/v1/media/${encodeURIComponent(stored.filename)}`;
  }
}
