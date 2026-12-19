import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import { SecretRedactor, type StationLogger } from '../logger.ts';
import { DEFAULT_PROXY_ID } from '../pool/types.ts';
import type { ProxyRegistry } from '../proxy/proxy-registry.ts';
import type { TransportTlsOptions } from '../proxy/proxy-transport.ts';
import {
  SESSION_DELETE_RPC_METHOD,
  SESSION_LIST_RPC_PATH,
} from './muse-wire-adapter.ts';
import {
  NoiseCipherState,
  NoiseXXInitiator,
  concatBytes,
  randomNoiseBytes,
} from './noise-crypto.ts';
import {
  NoiseFrameDecoder,
  type ProtoHeaderEntry,
  decodeProtoFields,
  encodeApplicationRequest,
  encodeNoiseTransportFrame,
  encodeServiceFrame,
  encodeServiceRequest,
} from './noise-proto.ts';
import {
  type NoiseWebSocket,
  WebSocketUpgradeError,
  connectNoiseWebSocket,
} from './ws-transport.ts';

/** Default `/chat/history` polling interval in milliseconds (400ms, matching the proven transport). */
export const DEFAULT_NOISE_HISTORY_POLL_INTERVAL_MS = 400;

/** Default per-RPC timeout in milliseconds (60 seconds). */
export const DEFAULT_NOISE_RPC_TIMEOUT_MS = 60_000;

/** Default WebSocket ping heartbeat interval in milliseconds (25 seconds). */
export const DEFAULT_NOISE_PING_INTERVAL_MS = 25_000;

/** Default Noise handshake timeout in milliseconds (60 seconds). */
export const DEFAULT_NOISE_HANDSHAKE_TIMEOUT_MS = 60_000;

/** Default maximum `/fs/read` download size (100 MB). */
export const DEFAULT_MAX_FILE_READ_BYTES = 100 * 1024 * 1024;

const NOISE_CHUNK_SIZE = 32_000;
const FS_READ_CHUNK_SIZE = 128 * 1024;
const SERVICE_DAEMON = 0;
const SERVICE_SENTINEL = 1;

/** Response returned by {@link MuseNoiseClient.sendRequest}. */
export interface NoiseRpcResponse {
  readonly status: number;
  readonly body: string;
}

/** Parsed media asset reference extracted from a presentation event. */
export interface NoiseMediaEntry {
  readonly path?: string;
  readonly url?: string;
  readonly mime?: string;
  readonly byteLen?: number;
}

/** Parsed presentation payload from `delta.presentation` or `/chat/history`. */
export interface NoisePresentation {
  readonly id?: string;
  readonly kind?: string;
  readonly imagePath?: string;
  readonly videos?: readonly NoiseMediaEntry[];
  readonly images?: readonly NoiseMediaEntry[];
  readonly fallbackText?: string;
}

/** Parsed snapshot returned by a single `GET /chat/history?session_id=...` poll. */
export interface NoiseHistoryPollSnapshot {
  readonly status: number;
  readonly rawBody: string;
  readonly text: string;
  readonly presentations: readonly NoisePresentation[];
  readonly hasActiveToolTask: boolean;
  readonly isAssistantCompleted: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

/** Result returned by {@link MuseNoiseClient.chat}. */
export interface NoiseChatTurnResult {
  readonly text: string;
  readonly presentations: readonly NoisePresentation[];
  readonly sessionId: string;
}

/** Options accepted by {@link MuseNoiseClient.chat}. */
export interface NoiseChatOptions {
  readonly sessionId?: string | null;
  readonly newSession?: boolean;
  readonly waitForKind?: 'image' | 'video';
  readonly timeoutMs?: number;
  readonly noMediaGraceMs?: number;
  readonly shouldFailFastNoMedia?: (text: string) => boolean;
  readonly clock?: () => Date;
  readonly signal?: AbortSignal;
  readonly onToken?: (delta: string) => void;
}

/** Construction options accepted by {@link MuseNoiseClient}. */
export interface MuseNoiseClientOptions {
  readonly wsUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly acceptLanguage?: string;
  readonly proxyId?: string;
  readonly proxyRegistry?: ProxyRegistry;
  readonly tlsOptions?: TransportTlsOptions;
  readonly handshakeTimeoutMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly handshakeSettleQuietMs?: number;
  readonly handshakeSettleMaxMs?: number;
  readonly historyPollIntervalMs?: number;
  readonly completionQuietTicks?: number;
  readonly silenceQuietTicks?: number;
  readonly mediaDebounceMs?: number;
  readonly pingIntervalMs?: number;
  readonly redactor?: SecretRedactor;
  readonly logger?: StationLogger;
}

interface PendingNoiseStream {
  readonly resolve: (val: NoiseRpcResponse) => void;
  readonly reject: (err: Error) => void;
  readonly chunks: string[];
  status: number | null;
  buffer: string;
  readonly resolveOnStatus: boolean;
  readonly decoder: TextDecoder;
  settled: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const val = record[key];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function readOptionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const val = record[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function parseMediaEntries(rawList: unknown): NoiseMediaEntry[] {
  if (!Array.isArray(rawList)) {
    return [];
  }
  const entries: NoiseMediaEntry[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) {
      continue;
    }
    const pathVal = readOptionalString(item, 'path');
    const urlVal = readOptionalString(item, 'url');
    const mimeVal = readOptionalString(item, 'mime');
    const byteLenVal = readOptionalNumber(item, 'byte_len');
    entries.push({
      ...(pathVal !== undefined ? { path: pathVal } : {}),
      ...(urlVal !== undefined ? { url: urlVal } : {}),
      ...(mimeVal !== undefined ? { mime: mimeVal } : {}),
      ...(byteLenVal !== undefined ? { byteLen: byteLenVal } : {}),
    });
  }
  return entries;
}

function parsePresentationObject(raw: Record<string, unknown>): NoisePresentation | null {
  const kind = readOptionalString(raw, 'kind');
  const data = isRecord(raw['data']) ? raw['data'] : undefined;
  if (kind === 'browser_task' || (data !== undefined && data['browser_task_id'] !== undefined)) {
    return null;
  }

  const images = data !== undefined ? parseMediaEntries(data['images']) : [];
  const videos = data !== undefined ? parseMediaEntries(data['videos']) : [];
  const imagePath = readOptionalString(raw, 'image_path');
  const fallbackText = data !== undefined ? readOptionalString(data, 'fallback_text') : undefined;
  const id = readOptionalString(raw, 'id');

  const isMedia =
    kind === 'image' ||
    kind === 'video' ||
    images.length > 0 ||
    videos.length > 0 ||
    imagePath !== undefined;
  if (!isMedia) {
    return null;
  }

  return {
    ...(id !== undefined ? { id } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(imagePath !== undefined ? { imagePath } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(videos.length > 0 ? { videos } : {}),
    ...(fallbackText !== undefined ? { fallbackText } : {}),
  };
}

function hasDuplicatePresentation(
  existing: readonly NoisePresentation[],
  candidate: NoisePresentation,
): boolean {
  const candidateFirstImg = candidate.images?.[0]?.path ?? candidate.images?.[0]?.url;
  const candidateFirstVid = candidate.videos?.[0]?.path ?? candidate.videos?.[0]?.url;
  return existing.some((item) => {
    if (candidate.id !== undefined && item.id === candidate.id) {
      return true;
    }
    if (candidate.imagePath !== undefined && item.imagePath === candidate.imagePath) {
      return true;
    }
    const existingImg = item.images?.[0]?.path ?? item.images?.[0]?.url;
    if (candidateFirstImg !== undefined && existingImg === candidateFirstImg) {
      return true;
    }
    const existingVid = item.videos?.[0]?.path ?? item.videos?.[0]?.url;
    if (candidateFirstVid !== undefined && existingVid === candidateFirstVid) {
      return true;
    }
    return false;
  });
}

function extractEventSessionId(payload: Record<string, unknown>): string | undefined {
  const direct = readOptionalString(payload, 'session_id') ?? readOptionalString(payload, 'chat_id');
  if (direct !== undefined) {
    return direct;
  }
  const chatContext = isRecord(payload['chat_context']) ? payload['chat_context'] : undefined;
  return chatContext !== undefined ? readOptionalString(chatContext, 'chat_id') : undefined;
}

function normalizeSessionUuid(rawId: string | null | undefined): string | null {
  if (rawId === null || rawId === undefined) {
    return null;
  }
  const str = rawId.trim();
  if (str.length === 0) {
    return null;
  }
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (uuidRegex.test(str)) {
    return str;
  }
  const hash = crypto.createHash('md5').update(`muse_sess_${str}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/**
 * Extracts a video file path (or direct URL) from a {@link NoisePresentation}.
 * Mirrors the proven extraction order: `videos[0].path` -> `sandbox://...` inside `fallback_text`.
 */
export function extractVideoLocation(presentation: NoisePresentation): {
  readonly path: string | null;
  readonly url: string | null;
  readonly mimeType: string;
  readonly byteLen: number;
} {
  const firstVid = presentation.videos?.[0];
  let pathVal = firstVid?.path ?? null;
  if (pathVal === null && presentation.fallbackText !== undefined) {
    const match = /sandbox:\/\/([^)\s]+)/.exec(presentation.fallbackText);
    if (match?.[1] !== undefined) {
      pathVal = match[1];
    }
  }
  return {
    path: pathVal,
    url: firstVid?.url ?? null,
    mimeType: firstVid?.mime ?? 'video/mp4',
    byteLen: firstVid?.byteLen ?? 0,
  };
}

/**
 * Extracts image locations from a {@link NoisePresentation}.
 */
export function extractImageLocations(presentation: NoisePresentation): ReadonlyArray<{
  readonly path: string | null;
  readonly url: string | null;
  readonly mimeType: string;
  readonly byteLen: number;
}> {
  if (presentation.images !== undefined && presentation.images.length > 0) {
    return presentation.images.map((img) => ({
      path: img.path ?? null,
      url: img.url ?? null,
      mimeType: img.mime ?? 'image/webp',
      byteLen: img.byteLen ?? 0,
    }));
  }
  if (presentation.imagePath !== undefined) {
    return [
      {
        path: presentation.imagePath,
        url: null,
        mimeType: 'image/webp',
        byteLen: 0,
      },
    ];
  }
  return [];
}

/**
 * Faithful TypeScript port of the Hatch `Noise_XX_25519_AESGCM_SHA256` WebSocket RPC client:
 * - 3-message Noise XX handshake with 32-byte client nonce payload (`[10, 32] || nonce`)
 * - Strict FIFO receive decryption queue and serialized encrypted send queue
 * - Protobuf `NoiseTransportFrame` (32KB chunks) -> `ServiceRequest` -> `ServiceFrame` -> `ApplicationRequest`
 * - `/chat/subscribe`, `/chat/stream`, `/chat/history`, `/fs/read`, `/session/delete`, `/approvals/:id/decide`
 */
export class MuseNoiseClient extends EventEmitter {
  private readonly wsUrl: string;
  private readonly headers: Readonly<Record<string, string>> | undefined;
  private readonly acceptLanguage: string | undefined;
  private readonly proxyId: string;
  private readonly proxyRegistry: ProxyRegistry | undefined;
  private readonly tlsOptions: TransportTlsOptions | undefined;
  private readonly handshakeTimeoutMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly handshakeSettleQuietMs: number;
  private readonly handshakeSettleMaxMs: number;
  private readonly historyPollIntervalMs: number;
  private readonly completionQuietTicks: number;
  private readonly silenceQuietTicks: number;
  private readonly mediaDebounceMs: number;
  private readonly pingIntervalMs: number;
  private readonly redactor: SecretRedactor;
  private readonly logger: StationLogger | undefined;

  private ws: NoiseWebSocket | null = null;
  private sendCipher: NoiseCipherState | null = null;
  private recvCipher: NoiseCipherState | null = null;
  private streamCounter = 1n;
  private readonly frameDecoder = new NoiseFrameDecoder();
  private readonly decoder = new TextDecoder();
  private readonly pendingStreams = new Map<string, PendingNoiseStream>();
  private readonly deviceId = `hatch-${crypto.randomBytes(5).toString('hex')}`;
  private sendQueue: Promise<void> = Promise.resolve();
  private globalEventBuffer = '';
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private highestSeq = 0;

  constructor(options: MuseNoiseClientOptions) {
    super();
    this.wsUrl = options.wsUrl;
    this.headers = options.headers;
    this.acceptLanguage = options.acceptLanguage;
    this.proxyId = options.proxyId ?? DEFAULT_PROXY_ID;
    this.proxyRegistry = options.proxyRegistry;
    this.tlsOptions = options.tlsOptions;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_NOISE_HANDSHAKE_TIMEOUT_MS;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_NOISE_RPC_TIMEOUT_MS;
    this.handshakeSettleQuietMs = options.handshakeSettleQuietMs ?? 350;
    this.handshakeSettleMaxMs = options.handshakeSettleMaxMs ?? 1_500;
    this.historyPollIntervalMs =
      options.historyPollIntervalMs ?? DEFAULT_NOISE_HISTORY_POLL_INTERVAL_MS;
    this.completionQuietTicks = options.completionQuietTicks ?? 12;
    this.silenceQuietTicks = options.silenceQuietTicks ?? 25;
    this.mediaDebounceMs = options.mediaDebounceMs ?? 1_500;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_NOISE_PING_INTERVAL_MS;
    this.redactor = options.redactor ?? new SecretRedactor();
    this.logger = options.logger;
  }

  /** Returns `true` when the encrypted Noise WebSocket transport is open and ready for RPCs. */
  isConnected(): boolean {
    return (
      this.ws !== null &&
      this.ws.readyState === 1 &&
      this.sendCipher !== null &&
      this.recvCipher !== null
    );
  }

  /** Connects the WebSocket, completes the Noise XX handshake, and subscribes to chat events. */
  async connect(): Promise<void> {
    const noise = new NoiseXXInitiator();
    await noise.initialize();
    const clientNonce = randomNoiseBytes(32);
    const msg1 = await noise.writeMessage1(concatBytes(new Uint8Array([10, 32]), clientNonce));

    const socket = await connectNoiseWebSocket({
      url: this.wsUrl,
      headers: this.headers,
      proxyId: this.proxyId,
      proxyRegistry: this.proxyRegistry,
      timeoutMs: this.handshakeTimeoutMs,
      tlsOptions: this.tlsOptions,
      redactor: this.redactor,
    });
    this.ws = socket;

    return new Promise<void>((resolve, reject) => {
      let isHandshaking = true;
      let connectSettled = false;
      let settleInterval: ReturnType<typeof setInterval> | null = null;
      let onAnyEvent: (() => void) | null = null;

      const clearSettleWatcher = (): void => {
        if (settleInterval !== null) {
          clearInterval(settleInterval);
          settleInterval = null;
        }
        if (onAnyEvent !== null) {
          this.off('event', onAnyEvent);
          onAnyEvent = null;
        }
      };

      const handshakeTimer = setTimeout(() => {
        if (connectSettled) {
          return;
        }
        isHandshaking = false;
        connectSettled = true;
        clearSettleWatcher();
        reject(new Error('Upstream WebSocket handshake timed out.'));
        this.close();
      }, this.handshakeTimeoutMs);
      handshakeTimer.unref();

      let messageQueue: Promise<void> = Promise.resolve();

      socket.on('message', (buf: Uint8Array) => {
        messageQueue = messageQueue
          .then(async () => {
            if (isHandshaking) {
              try {
                await noise.readMessage2(buf);
                const msg3 = await noise.writeMessage3(new Uint8Array(0));
                await socket.send(msg3);
                const [csSend, csRecv] = await noise.split();
                this.sendCipher = csSend;
                this.recvCipher = csRecv;
                isHandshaking = false;
                clearTimeout(handshakeTimer);

                if (this.pingTimer !== null) {
                  clearInterval(this.pingTimer);
                }
                this.pingTimer = setInterval(() => {
                  if (this.ws !== null && this.ws.readyState === 1) {
                    this.ws.ping();
                  }
                }, this.pingIntervalMs);
                this.pingTimer.unref();

                this.subscribe().catch((err: unknown) => {
                  this.logger?.debug('Noise /chat/subscribe failed', {
                    message: err instanceof Error ? err.message : String(err),
                  });
                });

                if (this.handshakeSettleQuietMs <= 0 || this.handshakeSettleMaxMs <= 0) {
                  if (!connectSettled) {
                    connectSettled = true;
                    resolve();
                  }
                  return;
                }

                const startTime = Date.now();
                let lastEventTime = Date.now();
                onAnyEvent = (): void => {
                  lastEventTime = Date.now();
                };
                this.on('event', onAnyEvent);

                const pollStep = Math.max(10, Math.min(100, this.handshakeSettleQuietMs));
                settleInterval = setInterval(() => {
                  const now = Date.now();
                  if (
                    now - lastEventTime >= this.handshakeSettleQuietMs ||
                    now - startTime >= this.handshakeSettleMaxMs
                  ) {
                    clearSettleWatcher();
                    if (!connectSettled) {
                      connectSettled = true;
                      resolve();
                    }
                  }
                }, pollStep);
                settleInterval.unref();
              } catch (err: unknown) {
                clearTimeout(handshakeTimer);
                clearSettleWatcher();
                const error = err instanceof Error ? err : new Error(String(err));
                if (!connectSettled) {
                  connectSettled = true;
                  reject(error);
                }
                this.close();
              }
              return;
            }

            if (this.recvCipher === null) {
              return;
            }
            try {
              const decrypted = await this.recvCipher.decryptWithAd(new Uint8Array(0), buf);
              this.handleDecryptedFrame(decrypted);
            } catch (err: unknown) {
              this.safeEmitError(err instanceof Error ? err : new Error(String(err)));
            }
          })
          .catch((err: unknown) => {
            this.safeEmitError(err instanceof Error ? err : new Error(String(err)));
          });
      });

      socket.on('error', (err: Error) => {
        if (!connectSettled) {
          isHandshaking = false;
          connectSettled = true;
          clearTimeout(handshakeTimer);
          clearSettleWatcher();
          reject(err);
          return;
        }
        this.safeEmitError(err);
      });

      socket.on('close', (code: number, reason: string) => {
        clearTimeout(handshakeTimer);
        clearSettleWatcher();
        if (this.pingTimer !== null) {
          clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        if (this.ws === socket) {
          this.ws = null;
        }
        this.frameDecoder.clear();
        if (!connectSettled) {
          isHandshaking = false;
          connectSettled = true;
          reject(new Error(`WebSocket closed before the handshake completed (code ${code}).`));
        }
        for (const stream of this.pendingStreams.values()) {
          if (!stream.settled) {
            stream.settled = true;
            stream.reject(
              new Error(
                `WebSocket connection to the upstream VM closed (code ${code}, reason: ${reason || 'none'}).`,
              ),
            );
          }
        }
        this.pendingStreams.clear();
        this.emit('close', { code, reason });
      });

      // Socket is already open after RFC 6455 upgrade: transmit Noise msg1 immediately.
      socket.send(msg1).catch((err: unknown) => {
        clearTimeout(handshakeTimer);
        clearSettleWatcher();
        const error = err instanceof Error ? err : new Error(String(err));
        if (!connectSettled) {
          connectSettled = true;
          reject(error);
        }
        this.close();
      });
    });
  }

  /** Subscribes to VM chat/status/approval stream events over Noise (`POST /chat/subscribe`). */
  subscribe(): Promise<NoiseRpcResponse> {
    return this.sendRequest(
      'POST',
      '/chat/subscribe',
      {
        after_stream_seq: 0,
        after_chat_event_seq: 0,
        capabilities: [
          'chat_cancel',
          'delta_stream',
          'custom_reactions',
          'custom_reactions_facebook_thumbs_up_v1',
        ],
      },
      [],
      true,
    );
  }

  /** Sends a protobuf-framed Noise RPC request and awaits the response (or initial status). */
  sendRequest(
    method: string,
    path: string,
    bodyObj: unknown = null,
    headers: readonly ProtoHeaderEntry[] = [],
    resolveOnStatus = false,
    serviceType: number | null = null,
    signal?: AbortSignal,
  ): Promise<NoiseRpcResponse> {
    if (signal?.aborted === true) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error('Upstream request aborted.'),
      );
    }

    const resolvedServiceType =
      serviceType !== null
        ? serviceType
        : path.startsWith('/approvals') || path.startsWith('/permissions')
          ? SERVICE_SENTINEL
          : SERVICE_DAEMON;

    const streamId = this.streamCounter;
    this.streamCounter += 1n;

    const hasExplicitAcceptLanguage = headers.some(
      (entry) => entry.key.toLowerCase() === 'accept-language',
    );
    const defaultHeaders: ProtoHeaderEntry[] = [
      { key: 'accept', value: 'application/json' },
      ...(this.acceptLanguage !== undefined && !hasExplicitAcceptLanguage
        ? [{ key: 'accept-language', value: this.acceptLanguage }]
        : []),
      ...headers,
    ];

    let bodyBytes: Uint8Array = new Uint8Array(0);
    if (bodyObj !== null && bodyObj !== undefined) {
      bodyBytes = new TextEncoder().encode(JSON.stringify(bodyObj));
      defaultHeaders.push({ key: 'content-type', value: 'application/json' });
    }

    const appReq = encodeApplicationRequest(method, path, defaultHeaders, bodyBytes, true);
    const svcFrame = encodeServiceFrame(streamId, appReq);
    const svcReq = encodeServiceRequest(resolvedServiceType, svcFrame);

    const totalChunks = Math.max(1, Math.ceil(svcReq.length / NOISE_CHUNK_SIZE));
    const chunkId = streamId;
    const socket = this.ws;
    const cipher = this.sendCipher;

    return new Promise<NoiseRpcResponse>((resolve, reject) => {
      const streamKey = streamId.toString();

      const abortHandler = (): void => {
        const pending = this.pendingStreams.get(streamKey);
        this.pendingStreams.delete(streamKey);
        if (pending !== undefined && !pending.settled) {
          pending.settled = true;
          pending.reject(
            signal?.reason instanceof Error
              ? signal.reason
              : new Error('Upstream request aborted.'),
          );
        }
      };

      const timeoutTimer = setTimeout(() => {
        const pending = this.pendingStreams.get(streamKey);
        this.pendingStreams.delete(streamKey);
        if (pending !== undefined && !pending.settled) {
          pending.settled = true;
          pending.reject(
            new Error(
              `Upstream request (${method} ${path}) timed out after ${this.rpcTimeoutMs / 1000}s.`,
            ),
          );
        }
      }, this.rpcTimeoutMs);
      timeoutTimer.unref();

      const streamEntry: PendingNoiseStream = {
        resolve: (val: NoiseRpcResponse): void => {
          clearTimeout(timeoutTimer);
          signal?.removeEventListener('abort', abortHandler);
          resolve(val);
        },
        reject: (err: Error): void => {
          clearTimeout(timeoutTimer);
          signal?.removeEventListener('abort', abortHandler);
          reject(err);
        },
        chunks: [],
        status: null,
        buffer: '',
        resolveOnStatus,
        decoder: new TextDecoder(),
        settled: false,
      };

      this.pendingStreams.set(streamKey, streamEntry);
      signal?.addEventListener('abort', abortHandler, { once: true });

      const send = async (): Promise<void> => {
        if (!this.pendingStreams.has(streamKey)) {
          return;
        }
        for (let i = 0; i < totalChunks; i += 1) {
          if (signal?.aborted === true) {
            throw signal.reason instanceof Error
              ? signal.reason
              : new Error('Upstream request aborted.');
          }
          if (this.ws !== socket || socket === null || socket.readyState !== 1 || cipher === null) {
            throw new Error('Upstream socket is not connected.');
          }
          const slice = svcReq.subarray(i * NOISE_CHUNK_SIZE, (i + 1) * NOISE_CHUNK_SIZE);
          const frame = encodeNoiseTransportFrame(chunkId, i, totalChunks, slice);
          const encrypted = await cipher.encryptWithAd(new Uint8Array(0), frame);
          await socket.send(encrypted);
        }
      };

      this.sendQueue = this.sendQueue.then(send).catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        const pending = this.pendingStreams.get(streamKey);
        this.pendingStreams.delete(streamKey);
        if (pending !== undefined && !pending.settled) {
          pending.settled = true;
          pending.reject(error);
        }
        if (signal?.aborted !== true && this.ws === socket) {
          this.close();
        }
      });

      if (signal?.aborted === true) {
        abortHandler();
      }
    });
  }

  /** Submits `POST /chat/stream` with a fresh or provided session UUID and resolves on status. */
  async startChatStream(
    prompt: string,
    options: { readonly sessionId?: string | null; readonly newSession?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly sessionId: string; readonly response: NoiseRpcResponse }> {
    let streamSessionId = normalizeSessionUuid(options.sessionId);
    if (streamSessionId === null || options.newSession === true) {
      streamSessionId = crypto.randomUUID();
    }

    const items: Array<Readonly<Record<string, unknown>>> = [];
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length > 0) {
      items.push({ type: 'text', text: trimmedPrompt });
    }

    const requestPayload = {
      items,
      node_id: this.deviceId,
      session_id: streamSessionId,
      capabilities: ['chat_cancel', 'delta_stream'],
    };

    const response = await this.sendRequest(
      'POST',
      '/chat/stream',
      requestPayload,
      [],
      true,
      null,
      options.signal,
    );

    if (response.body.length > 0) {
      try {
        const parsed: unknown = JSON.parse(response.body);
        if (isRecord(parsed)) {
          const serverSessionId = readOptionalString(parsed, 'session_id');
          if (serverSessionId !== undefined) {
            streamSessionId = serverSessionId;
          }
        }
      } catch {
        // Ignore partial or non-JSON status bodies.
      }
    }

    return {
      sessionId: streamSessionId,
      response,
    };
  }

  /** Executes a single `GET /chat/history?session_id=...` RPC and parses turn text, media, and status. */
  async pollChatHistoryOnce(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<NoiseHistoryPollSnapshot> {
    const res = await this.sendRequest(
      'GET',
      `/chat/history?session_id=${encodeURIComponent(sessionId)}`,
      null,
      [],
      false,
      null,
      signal,
    );

    if (res.status !== 200) {
      return {
        status: res.status,
        rawBody: res.body,
        text: '',
        presentations: [],
        hasActiveToolTask: false,
        isAssistantCompleted: false,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      return {
        status: res.status,
        rawBody: res.body,
        text: '',
        presentations: [],
        hasActiveToolTask: false,
        isAssistantCompleted: false,
      };
    }

    if (!isRecord(parsed)) {
      return {
        status: res.status,
        rawBody: res.body,
        text: '',
        presentations: [],
        hasActiveToolTask: false,
        isAssistantCompleted: false,
      };
    }

    if (isRecord(parsed['error'])) {
      const errorCode = readOptionalString(parsed['error'], 'code');
      const errorMessage = readOptionalString(parsed['error'], 'message');
      return {
        status: res.status,
        rawBody: res.body,
        text: '',
        presentations: [],
        hasActiveToolTask: false,
        isAssistantCompleted: false,
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
      };
    }

    const resultObj = isRecord(parsed['result']) ? parsed['result'] : undefined;
    const rawEvents =
      resultObj !== undefined && Array.isArray(resultObj['chat_events'])
        ? resultObj['chat_events']
        : [];
    const events: Array<Record<string, unknown>> = [];
    for (const item of rawEvents) {
      if (isRecord(item)) {
        events.push(item);
      }
    }

    let lastUserIdx = -1;
    for (let idx = 0; idx < events.length; idx += 1) {
      const ev = events[idx];
      if (ev !== undefined && (ev['role'] === 'user' || ev['event_name'] === 'message.user')) {
        lastUserIdx = idx;
      }
    }
    const turnEvents = lastUserIdx !== -1 ? events.slice(lastUserIdx + 1) : events;

    const presentations: NoisePresentation[] = [];
    const textBlocks: string[] = [];
    let hasActiveToolTask = false;
    let isAssistantCompleted = false;
    let errorCode: string | undefined;
    let errorMessage: string | undefined;

    for (const evItem of turnEvents) {
      const payload = isRecord(evItem['payload']) ? evItem['payload'] : evItem;

      if (isRecord(payload['error'])) {
        errorCode = readOptionalString(payload['error'], 'code') ?? errorCode;
        errorMessage = readOptionalString(payload['error'], 'message') ?? errorMessage;
      }

      const pres = parsePresentationObject(payload);
      if (pres !== null && !hasDuplicatePresentation(presentations, pres)) {
        presentations.push(pres);
      }
      if (Array.isArray(payload['presentations'])) {
        for (const nested of payload['presentations']) {
          if (isRecord(nested)) {
            const nestedPres = parsePresentationObject(nested);
            if (nestedPres !== null && !hasDuplicatePresentation(presentations, nestedPres)) {
              presentations.push(nestedPres);
            }
          }
        }
      }

      const dataObj = isRecord(payload['data'])
        ? payload['data']
        : isRecord(evItem['data'])
          ? evItem['data']
          : undefined;
      const statusToken = (
        readOptionalString(dataObj ?? {}, 'status') ??
        readOptionalString(payload, 'status') ??
        ''
      ).toLowerCase();
      const displayStateToken = (
        readOptionalString(dataObj ?? {}, 'display_state') ??
        readOptionalString(dataObj ?? {}, 'display_status') ??
        ''
      ).toLowerCase();
      if (
        statusToken === 'running' ||
        statusToken === 'queued' ||
        statusToken === 'in_progress' ||
        displayStateToken === 'working' ||
        displayStateToken === 'starting'
      ) {
        hasActiveToolTask = true;
      }

      const isAssistantMsg =
        (evItem['role'] === 'assistant' || evItem['event_name'] === 'message.assistant') &&
        evItem['event_name'] !== 'delta.presentation' &&
        evItem['kind'] !== 'browser_task' &&
        payload['kind'] !== 'browser_task' &&
        dataObj?.['browser_task_id'] === undefined;

      if (isAssistantMsg) {
        const textVal =
          readOptionalString(evItem, 'display_text') ??
          readOptionalString(payload, 'content') ??
          '';
        if (textVal.trim().length > 0 && !textBlocks.includes(textVal)) {
          textBlocks.push(textVal);
        }
        if (evItem['status'] === 'completed' || payload['status'] === 'completed') {
          isAssistantCompleted = true;
        }
      }
    }

    return {
      status: res.status,
      rawBody: res.body,
      text: textBlocks.join('\n\n'),
      presentations,
      hasActiveToolTask,
      isAssistantCompleted,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    };
  }

  /**
   * Executes a full chat / image / video turn over Noise (`/chat/stream` + 400ms `/chat/history`
   * polling + live stream event listeners), faithfully mirroring the proven Gateway turn engine.
   */
  async chat(prompt: string, options: NoiseChatOptions = {}): Promise<NoiseChatTurnResult> {
    if (options.signal?.aborted === true) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('Chat session aborted.');
    }

    const defaultTimeoutMs = options.waitForKind === 'video' ? 2_600_000 : 180_000;
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;

    let streamSessionId = normalizeSessionUuid(options.sessionId);
    if (streamSessionId === null || options.newSession === true) {
      streamSessionId = crypto.randomUUID();
    }

    return new Promise<NoiseChatTurnResult>((resolve, reject) => {
      const getNow = options.clock ?? (() => new Date());
      const graceOriginMs = getNow().getTime();
      let fullResponse = '';
      const presentations: NoisePresentation[] = [];
      let isDone = false;
      let debounceTimer: ReturnType<typeof setTimeout> | null = null;
      let overallTimer: ReturnType<typeof setTimeout> | null = null;
      let pollStarterTimer: ReturnType<typeof setTimeout> | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let latestActivityCode = 'unknown';
      let sessionCompleted = false;
      let unchangedTicks = 0;
      let lastPolledText = '';
      let polling = false;
      let noMediaFirstSeenAtMs: number | null = null;
      let noMediaText: string | null = null;

      const hasExpectedMedia = (): boolean => {
        if (options.waitForKind === 'video') {
          return presentations.some(
            (p) => p.kind === 'video' || (p.videos !== undefined && p.videos.length > 0),
          );
        }
        if (options.waitForKind === 'image') {
          return presentations.some(
            (p) =>
              p.kind === 'image' ||
              (p.images !== undefined && p.images.length > 0) ||
              p.imagePath !== undefined,
          );
        }
        return false;
      };

      const hasTurnContent = (): boolean => {
        if (options.waitForKind !== undefined) {
          return hasExpectedMedia();
        }
        return fullResponse.length > 0;
      };

      const isForSession = (payload: Record<string, unknown>): boolean => {
        return extractEventSessionId(payload) === streamSessionId;
      };

      const cleanup = (): void => {
        if (pollStarterTimer !== null) {
          clearTimeout(pollStarterTimer);
          pollStarterTimer = null;
        }
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        if (overallTimer !== null) {
          clearTimeout(overallTimer);
          overallTimer = null;
        }
        this.off('text_delta', handleDelta);
        this.off('presentation', handlePresentation);
        this.off('agent_status', handleStatus);
        this.off('message_done', handleDone);
        this.off('event', handleAnyEvent);
        this.off('close', handleClose);
        options.signal?.removeEventListener('abort', handleAbort);
      };

      const finish = async (): Promise<void> => {
        if (isDone) {
          return;
        }
        isDone = true;
        cleanup();

        if (fullResponse.length === 0 && options.waitForKind === undefined && streamSessionId !== null) {
          try {
            const snap = await this.pollChatHistoryOnce(streamSessionId);
            if (snap.text.length > 0) {
              fullResponse = snap.text;
              options.onToken?.(snap.text);
            }
          } catch {
            // Fallback history read is best-effort.
          }
        }

        resolve({
          text: fullResponse,
          presentations,
          sessionId: streamSessionId ?? '',
        });
      };

      const fail = async (err: Error): Promise<void> => {
        if (isDone) {
          return;
        }
        isDone = true;
        cleanup();
        if (streamSessionId !== null && this.ws?.readyState === 1) {
          const deleted = await this.deleteSession(streamSessionId).catch(() => null);
          if (deleted === null || !deleted.ok) {
            this.close();
          }
        }
        reject(err);
      };

      const handleDelta = (text: string, payload: Record<string, unknown>): void => {
        if (isDone || !isForSession(payload)) {
          return;
        }
        fullResponse += text;
        lastPolledText = fullResponse;
        options.onToken?.(text);
        unchangedTicks = 0;
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
      };

      const handlePresentation = (payload: Record<string, unknown>): void => {
        if (isDone || !isForSession(payload)) {
          return;
        }
        const parsedPres = parsePresentationObject(payload);
        if (parsedPres === null) {
          return;
        }
        if (!hasDuplicatePresentation(presentations, parsedPres)) {
          presentations.push(parsedPres);
        }
        unchangedTicks = 0;
        if (options.waitForKind !== undefined && hasExpectedMedia()) {
          if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
          }
          debounceTimer = setTimeout(() => {
            void finish();
          }, this.mediaDebounceMs);
          debounceTimer.unref();
        }
      };

      const handleStatus = (payload: Record<string, unknown>): void => {
        if (isDone || !isForSession(payload)) {
          return;
        }
        const code = readOptionalString(payload, 'activity_code');
        if (code !== undefined) {
          latestActivityCode = code;
        }
        if (
          code === 'working' ||
          code === 'making_something' ||
          code === 'responding' ||
          code === 'thinking' ||
          code === 'running'
        ) {
          unchangedTicks = 0;
          if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
          }
        }
        if ((code === 'online' || code === 'idle') && sessionCompleted && hasTurnContent()) {
          if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
          }
          debounceTimer = setTimeout(() => {
            void pollHistory().then(() => finish());
          }, this.mediaDebounceMs);
          debounceTimer.unref();
        }
      };

      const handleDone = (payload: Record<string, unknown>): void => {
        if (isDone || !isForSession(payload)) {
          return;
        }
        const transcript = isRecord(payload['transcript']) ? payload['transcript'] : undefined;
        const messages =
          transcript !== undefined && Array.isArray(transcript['messages'])
            ? transcript['messages']
            : [];
        for (const msg of messages) {
          if (isRecord(msg) && msg['role'] === 'assistant' && Array.isArray(msg['content'])) {
            const pieces: string[] = [];
            for (const part of msg['content']) {
              if (isRecord(part) && typeof part['text'] === 'string') {
                pieces.push(part['text']);
              }
            }
            const transcriptText = pieces.join('');
            if (transcriptText.length > fullResponse.length) {
              if (fullResponse.length === 0) {
                fullResponse = transcriptText;
                lastPolledText = fullResponse;
                options.onToken?.(transcriptText);
              } else if (transcriptText.startsWith(fullResponse)) {
                const delta = transcriptText.slice(fullResponse.length);
                fullResponse = transcriptText;
                lastPolledText = fullResponse;
                if (delta.length > 0) {
                  options.onToken?.(delta);
                }
              }
            }
          }
        }

        if (Array.isArray(payload['presentations'])) {
          for (const rawPres of payload['presentations']) {
            if (isRecord(rawPres)) {
              const pres = parsePresentationObject(rawPres);
              if (pres !== null && !hasDuplicatePresentation(presentations, pres)) {
                presentations.push(pres);
              }
            }
          }
        }

        void pollHistory();

        if (options.waitForKind !== undefined && hasExpectedMedia()) {
          if (debounceTimer !== null) {
            clearTimeout(debounceTimer);
          }
          debounceTimer = setTimeout(() => {
            void finish();
          }, this.mediaDebounceMs);
          debounceTimer.unref();
        }
      };

      const pollHistory = async (): Promise<void> => {
        if (isDone || streamSessionId === null) {
          return;
        }
        if (polling) {
          return;
        }
        polling = true;
        try {
          const snapshot = await this.pollChatHistoryOnce(streamSessionId, options.signal);
          if (isDone) {
            return;
          }
          if (snapshot.status !== 200) {
            await fail(
              new WebSocketUpgradeError(
                snapshot.status,
                `Noise /chat/history returned HTTP ${snapshot.status}`,
                snapshot.rawBody,
              ),
            );
            return;
          }
          if (snapshot.errorCode !== undefined || snapshot.errorMessage !== undefined) {
            await fail(
              new WebSocketUpgradeError(
                502,
                snapshot.errorMessage ?? `Noise /chat/history error (${snapshot.errorCode ?? 'unknown'})`,
                snapshot.rawBody,
              ),
            );
            return;
          }

          for (const pres of snapshot.presentations) {
            if (!hasDuplicatePresentation(presentations, pres)) {
              presentations.push(pres);
            }
          }

          if (snapshot.text.length > 0) {
            if (snapshot.text.length > fullResponse.length) {
              if (snapshot.text.startsWith(fullResponse)) {
                const delta = snapshot.text.slice(fullResponse.length);
                fullResponse = snapshot.text;
                if (delta.length > 0) {
                  options.onToken?.(delta);
                }
              } else if (fullResponse.length === 0) {
                fullResponse = snapshot.text;
                options.onToken?.(snapshot.text);
              } else {
                fullResponse = snapshot.text;
              }
              unchangedTicks = 0;
              lastPolledText = snapshot.text;
            }

            if (snapshot.text === lastPolledText) {
              const isWorking =
                snapshot.hasActiveToolTask ||
                latestActivityCode === 'working' ||
                latestActivityCode === 'making_something' ||
                latestActivityCode === 'responding' ||
                latestActivityCode === 'thinking' ||
                latestActivityCode === 'running';
              if (!isWorking) {
                unchangedTicks += 1;
              } else {
                unchangedTicks = 0;
                noMediaFirstSeenAtMs = null;
                noMediaText = null;
              }
            }

            const isAllCompleted =
              (sessionCompleted || snapshot.isAssistantCompleted) && !snapshot.hasActiveToolTask;
            const requiredTicks = isAllCompleted
              ? this.completionQuietTicks
              : this.silenceQuietTicks;

            if (hasTurnContent() && !snapshot.hasActiveToolTask && unchangedTicks >= requiredTicks) {
              await finish();
              return;
            }
            if (
              options.waitForKind !== undefined &&
              isAllCompleted &&
              !hasExpectedMedia() &&
              unchangedTicks >= this.completionQuietTicks
            ) {
              if (options.shouldFailFastNoMedia?.(fullResponse) === true) {
                await finish();
                return;
              }
              if (options.noMediaGraceMs !== undefined && options.noMediaGraceMs > 0) {
                const nowMs = getNow().getTime();
                const elapsedMs = nowMs - graceOriginMs;
                const isNewSighting =
                  noMediaFirstSeenAtMs === null || noMediaText !== fullResponse;
                if (isNewSighting) {
                  noMediaFirstSeenAtMs = nowMs;
                  noMediaText = fullResponse;
                } else if (elapsedMs >= options.noMediaGraceMs) {
                  await finish();
                  return;
                }
              } else {
                // Assistant completed with text only (no media) — return so caller can classify no-media / policy / region block.
                await finish();
                return;
              }
            }
          } else if (
            options.waitForKind !== undefined &&
            hasExpectedMedia() &&
            presentations.length > 0
          ) {
            await finish();
            return;
          }
        } catch {
          // Transient poll errors are tolerated until overall timeout or socket close.
        } finally {
          polling = false;
        }
      };

      const handleAnyEvent = (ev: Record<string, unknown>): void => {
        if (isDone) {
          return;
        }
        const payload = isRecord(ev['payload']) ? ev['payload'] : {};
        const sId = readOptionalString(ev, 'session_id') ?? extractEventSessionId(payload);
        const eventName = readOptionalString(ev, 'event') ?? '';

        if (sId === undefined || sId === streamSessionId) {
          if (
            eventName === 'approvals.snapshot' ||
            eventName.startsWith('task.') ||
            eventName.includes('approval')
          ) {
            unchangedTicks = 0;
          }
        }

        if (sId === streamSessionId && eventName === 'sessions.updated') {
          const sess = isRecord(payload['session']) ? payload['session'] : undefined;
          const change = readOptionalString(payload, 'change');
          if (sess !== undefined) {
            if (sess['status'] === 'completed' && change !== 'created') {
              sessionCompleted = true;
              void pollHistory();
            } else if (sess['status'] === 'running') {
              sessionCompleted = false;
              unchangedTicks = 0;
              void pollHistory();
            }
          }
        }
      };

      const handleAbort = (): void => {
        const err =
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new Error('Chat session aborted.');
        void fail(err);
      };

      const handleClose = (): void => {
        void fail(new Error('Upstream socket closed during chat.'));
      };

      this.on('text_delta', handleDelta);
      this.on('presentation', handlePresentation);
      this.on('agent_status', handleStatus);
      this.on('message_done', handleDone);
      this.on('event', handleAnyEvent);
      this.on('close', handleClose);
      options.signal?.addEventListener('abort', handleAbort, { once: true });

      overallTimer = setTimeout(() => {
        const label =
          options.waitForKind === 'video'
            ? 'Video generation'
            : options.waitForKind === 'image'
              ? 'Image generation'
              : 'Chat session';
        void fail(new Error(`${label} timed out after ${timeoutMs / 1000}s.`));
      }, timeoutMs);
      overallTimer.unref();

      const startDelayMs = Math.min(300, this.historyPollIntervalMs);
      pollStarterTimer = setTimeout(() => {
        if (isDone) {
          return;
        }
        void pollHistory();
        pollTimer = setInterval(() => {
          void pollHistory();
        }, this.historyPollIntervalMs);
        pollTimer.unref();
      }, startDelayMs);
      pollStarterTimer.unref();

      void (async () => {
        try {
          const started = await this.startChatStream(prompt, {
            sessionId: streamSessionId,
            newSession: false,
            signal: options.signal,
          });
          streamSessionId = started.sessionId;
          if (started.response.status !== 200) {
            await fail(
              new WebSocketUpgradeError(
                started.response.status,
                `Noise /chat/stream returned HTTP ${started.response.status}`,
                started.response.body,
              ),
            );
          }
        } catch (err: unknown) {
          await fail(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  }

  /** Reads a binary file from the VM via chunked `POST /fs/read` (128KB chunks, stripping `sandbox://`). */
  async readFile(
    filePath: string,
    maxBytes: number = DEFAULT_MAX_FILE_READ_BYTES,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const cleanPath = filePath.replace(/^sandbox:\/\//, '');
    let offset = 0;
    const buffers: Buffer[] = [];

    while (offset <= maxBytes) {
      if (signal?.aborted === true) {
        throw signal.reason instanceof Error ? signal.reason : new Error('File read aborted.');
      }
      const res = await this.sendRequest(
        'POST',
        '/fs/read',
        {
          path: cleanPath,
          offset,
          len: Math.min(FS_READ_CHUNK_SIZE, maxBytes - offset + 1),
        },
        [],
        false,
        null,
        signal,
      );

      if (res.status !== 200) {
        throw new Error(`Failed to read file ${cleanPath}: HTTP ${res.status}`);
      }

      const parsed: unknown = JSON.parse(res.body);
      if (!isRecord(parsed) || parsed['ok'] !== true || !isRecord(parsed['result'])) {
        throw new Error(`Failed to read file ${cleanPath}: invalid /fs/read payload`);
      }

      const result = parsed['result'];
      const dataBase64 = readOptionalString(result, 'data_base64');
      const eof = result['eof'] === true;
      const chunkLen = readOptionalNumber(result, 'len');

      if (dataBase64 !== undefined) {
        const decoded = Buffer.from(dataBase64, 'base64');
        if (offset + decoded.length > maxBytes) {
          throw new Error(`Upstream file exceeds the ${maxBytes} byte download limit.`);
        }
        buffers.push(decoded);
        offset += decoded.length;
        if (eof) {
          break;
        }
        if (chunkLen === 0 || decoded.length === 0) {
          throw new Error('Upstream file read stopped before EOF.');
        }
      } else {
        if (eof) {
          break;
        }
        throw new Error('Upstream file read stopped before EOF.');
      }
    }

    return Buffer.concat(buffers);
  }

  /** Lists recorded VM chat sessions via the session-list Noise RPC. */
  async listSessions(): Promise<unknown[]> {
    const res = await this.sendRequest('GET', SESSION_LIST_RPC_PATH);
    if (res.status !== 200) {
      throw new Error(`Failed to list sessions: HTTP ${res.status}`);
    }
    const parsed: unknown = JSON.parse(res.body);
    if (isRecord(parsed) && isRecord(parsed['result']) && Array.isArray(parsed['result']['sessions'])) {
      return parsed['result']['sessions'];
    }
    return [];
  }

  /** Deletes a VM chat session via `POST /session/delete`. */
  async deleteSession(sessionId: string): Promise<{ readonly ok: boolean; readonly deleted?: boolean }> {
    if (sessionId.trim().length === 0) {
      return { ok: false };
    }
    try {
      const res = await this.sendRequest('POST', '/session/delete', {
        method: SESSION_DELETE_RPC_METHOD,
        session_id: sessionId,
      });
      if (res.status === 200) {
        const parsed: unknown = JSON.parse(res.body);
        const deleted =
          isRecord(parsed) && isRecord(parsed['result']) && parsed['result']['deleted'] === true;
        return { ok: true, deleted };
      }
      return { ok: false };
    } catch {
      return { ok: false };
    }
  }

  /** Decides on a Sentinel egress approval via `POST /approvals/:id/decide`. */
  async decideApproval(approvalId: string, decision = 'allow_once'): Promise<NoiseRpcResponse | null> {
    const cleanId = approvalId.trim();
    if (cleanId.length === 0) {
      return null;
    }
    try {
      return await this.sendRequest(
        'POST',
        `/approvals/${encodeURIComponent(cleanId)}/decide`,
        { decision },
        [],
        false,
        SERVICE_SENTINEL,
      );
    } catch {
      return this.sendRequest(
        'POST',
        `/approvals/${encodeURIComponent(cleanId)}/decide`,
        { decision },
        [],
        false,
        SERVICE_DAEMON,
      );
    }
  }

  /** Cleanly closes timers, pending streams, and the underlying WebSocket connection. */
  close(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.frameDecoder.clear();
    for (const stream of this.pendingStreams.values()) {
      if (!stream.settled) {
        stream.settled = true;
        stream.reject(new Error('The upstream client connection was closed.'));
      }
    }
    this.pendingStreams.clear();
    if (this.ws !== null) {
      const socket = this.ws;
      this.ws = null;
      socket.close();
    }
  }

  private safeEmitError(err: Error): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    }
  }

  private handleDecryptedFrame(frame: Uint8Array): void {
    const fields = decodeProtoFields(frame);
    const chunkIdField = fields.find((f) => f.fieldNum === 1 && f.wireType === 0);
    const chunkIndexField = fields.find((f) => f.fieldNum === 2 && f.wireType === 0);
    const totalChunksField = fields.find((f) => f.fieldNum === 3 && f.wireType === 0);
    const payloadField = fields.find((f) => f.fieldNum === 4 && f.wireType === 2);

    if (payloadField === undefined || payloadField.wireType !== 2) {
      return;
    }

    const chunkId = chunkIdField !== undefined && chunkIdField.wireType === 0 ? chunkIdField.value : 0n;
    const chunkIndex =
      chunkIndexField !== undefined && chunkIndexField.wireType === 0
        ? Number(chunkIndexField.value)
        : 0;
    const totalChunks =
      totalChunksField !== undefined && totalChunksField.wireType === 0
        ? Number(totalChunksField.value)
        : 1;

    const assembled = this.frameDecoder.decode(chunkId, chunkIndex, totalChunks, payloadField.value);
    if (assembled === null) {
      return;
    }

    const svcRespFields = decodeProtoFields(assembled);
    const svcFrameField = svcRespFields.find((f) => f.fieldNum === 1 && f.wireType === 2);
    if (svcFrameField === undefined || svcFrameField.wireType !== 2) {
      return;
    }

    const frameFields = decodeProtoFields(svcFrameField.value);
    const streamIdField = frameFields.find((f) => f.fieldNum === 1 && f.wireType === 0);
    const streamId =
      streamIdField !== undefined && streamIdField.wireType === 0
        ? streamIdField.value.toString()
        : 'unknown';

    const stream = this.pendingStreams.get(streamId);

    const appRespField = frameFields.find((f) => f.fieldNum === 3 && f.wireType === 2);
    if (appRespField !== undefined && appRespField.wireType === 2) {
      const appRespFields = decodeProtoFields(appRespField.value);
      const statusField = appRespFields.find((f) => f.fieldNum === 1 && f.wireType === 0);
      const bodyField = appRespFields.find((f) => f.fieldNum === 3 && f.wireType === 2);
      const endBodyField = appRespFields.find((f) => f.fieldNum === 4 && f.wireType === 0);
      const status =
        statusField !== undefined && statusField.wireType === 0 ? Number(statusField.value) : 200;

      if (stream !== undefined) {
        stream.status = status;
      }
      if (bodyField !== undefined && bodyField.wireType === 2 && bodyField.value.length > 0) {
        const text =
          stream !== undefined
            ? stream.decoder.decode(bodyField.value)
            : this.decoder.decode(bodyField.value);
        this.processStreamText(stream, text);
      }

      const isEnd =
        endBodyField !== undefined && endBodyField.wireType === 0
          ? endBodyField.value !== 0n
          : false;

      if (stream !== undefined && !stream.settled) {
        if (stream.resolveOnStatus) {
          stream.settled = true;
          stream.resolve({
            status: stream.status ?? status,
            body: stream.chunks.join(''),
          });
        } else if (isEnd) {
          stream.settled = true;
          stream.resolve({
            status: stream.status ?? status,
            body: stream.chunks.join(''),
          });
          this.pendingStreams.delete(streamId);
        }
      }
    }

    const bodyChunkField = frameFields.find((f) => f.fieldNum === 4 && f.wireType === 2);
    if (bodyChunkField !== undefined && bodyChunkField.wireType === 2) {
      const bcFields = decodeProtoFields(bodyChunkField.value);
      const dataField = bcFields.find((f) => f.fieldNum === 1 && f.wireType === 2);
      const endBodyField = bcFields.find((f) => f.fieldNum === 2 && f.wireType === 0);
      const isEnd =
        endBodyField !== undefined && endBodyField.wireType === 0
          ? endBodyField.value !== 0n
          : false;

      if (dataField !== undefined && dataField.wireType === 2 && dataField.value.length > 0) {
        const text =
          stream !== undefined
            ? stream.decoder.decode(dataField.value, { stream: !isEnd })
            : this.decoder.decode(dataField.value, { stream: !isEnd });
        this.processStreamText(stream, text);
      }

      if (isEnd && stream !== undefined) {
        if (!stream.settled) {
          stream.settled = true;
          stream.resolve({
            status: stream.status ?? 200,
            body: stream.chunks.join(''),
          });
        }
        if (!stream.resolveOnStatus) {
          this.pendingStreams.delete(streamId);
        }
      }
    }
  }

  private processStreamText(stream: PendingNoiseStream | undefined, text: string): void {
    if (text.length === 0) {
      return;
    }
    if (stream !== undefined) {
      stream.chunks.push(text);
      stream.buffer += text;
    } else {
      this.globalEventBuffer += text;
    }

    const buf = stream !== undefined ? stream.buffer : this.globalEventBuffer;
    const lines = buf.split('\n');
    const remainder = lines.pop() ?? '';
    if (stream !== undefined) {
      stream.buffer = remainder;
    } else {
      this.globalEventBuffer = remainder;
    }

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      try {
        const json: unknown = JSON.parse(trimmed);
        if (isRecord(json)) {
          this.handleEvent(json);
        }
      } catch {
        // Ignore partial JSON lines or non-JSON body chunks.
      }
    }
  }

  private handleEvent(event: Record<string, unknown>): void {
    const seq = readOptionalNumber(event, 'seq');
    if (seq !== undefined && seq > this.highestSeq) {
      this.highestSeq = seq;
    }

    this.emit('event', event);

    const eventName = readOptionalString(event, 'event') ?? '';
    const payload = isRecord(event['payload']) ? event['payload'] : {};

    if (eventName === 'delta.text_append') {
      const text = readOptionalString(payload, 'text') ?? '';
      this.emit('text_delta', text, payload, seq);
    } else if (eventName === 'delta.presentation') {
      this.emit('presentation', payload, seq);
    } else if (eventName === 'delta.message_done') {
      this.emit('message_done', payload, seq);
    } else if (eventName === 'agent.status') {
      this.emit('agent_status', payload, seq);
    } else if (eventName === 'approvals.snapshot') {
      const pending = Array.isArray(payload['pending_approvals'])
        ? payload['pending_approvals']
        : Array.isArray(payload['pending'])
          ? payload['pending']
          : [];
      for (const item of pending) {
        if (!isRecord(item)) {
          continue;
        }
        const appId = readOptionalString(item, 'approval_id') ?? readOptionalString(item, 'approvalId');
        const status = readOptionalString(item, 'status') ?? 'pending';
        if (appId !== undefined && status === 'pending') {
          this.decideApproval(appId, 'allow_once').catch(() => undefined);
        }
      }
    } else if (eventName.includes('approval')) {
      const appId = readOptionalString(payload, 'approval_id') ?? readOptionalString(payload, 'approvalId');
      const status = readOptionalString(payload, 'status') ?? 'pending';
      if (appId !== undefined && status === 'pending') {
        this.decideApproval(appId, 'allow_once').catch(() => undefined);
      }
    }
  }
}
