import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

import { notFoundError } from '../errors/station-error.ts';
import { REDACTED_VALUE, SecretRedactor } from '../logger.ts';
import { DEFAULT_PROXY_ID } from '../pool/types.ts';
import type { ProxyRegistry } from '../proxy/proxy-registry.ts';
import type { TransportTlsOptions } from '../proxy/proxy-transport.ts';
import {
  type Socks5ProxyTarget,
  establishSocks5Tunnel,
  isSocks5ProxyUrl,
  parseSocks5ProxyUrl,
  scrubSocks5ErrorMessage,
} from '../proxy/socks5-client.ts';
import type { ProxyRecord } from '../proxy/types.ts';

/** Standard RFC 6455 WebSocket handshake GUID. */
export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** RFC 6455 opcode constants. */
export const WS_OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const;

/** Decoded RFC 6455 WebSocket frame. */
export interface WsParsedFrame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly masked: boolean;
  readonly payload: Buffer;
}

/** Computes the RFC 6455 `Sec-WebSocket-Accept` header value for a client key. */
export function computeWsAcceptKey(secWebSocketKey: string): string {
  return crypto
    .createHash('sha1')
    .update(`${secWebSocketKey}${WS_GUID}`, 'utf8')
    .digest('base64');
}

/** Encodes a single RFC 6455 frame (masked for client-to-server, unmasked for server-to-client). */
export function encodeWsFrame(
  opcode: number,
  payload: Uint8Array,
  masked: boolean,
  fin = true,
): Buffer {
  const data = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  const length = data.length;
  const headerParts: Buffer[] = [];

  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;

  if (length < 126) {
    headerParts.push(Buffer.from([firstByte, maskBit | length]));
  } else if (length < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = firstByte;
    hdr[1] = maskBit | 126;
    hdr.writeUInt16BE(length, 2);
    headerParts.push(hdr);
  } else {
    const hdr = Buffer.alloc(10);
    hdr[0] = firstByte;
    hdr[1] = maskBit | 127;
    hdr.writeBigUInt64BE(BigInt(length), 2);
    headerParts.push(hdr);
  }

  if (masked) {
    const maskKey = crypto.randomBytes(4);
    headerParts.push(maskKey);
    const maskedPayload = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i += 1) {
      maskedPayload[i] = (data[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
    }
    return Buffer.concat([...headerParts, maskedPayload]);
  }

  return Buffer.concat([...headerParts, data]);
}

/** Incremental RFC 6455 binary frame parser handling arbitrary TCP chunk boundaries. */
export class WsFrameParser {
  private buffer: Buffer = Buffer.alloc(0);

  /** Appends incoming socket bytes and returns all complete frames decoded so far. */
  push(chunk: Buffer): WsParsedFrame[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: WsParsedFrame[] = [];

    while (this.buffer.length >= 2) {
      const byte0 = this.buffer[0] ?? 0;
      const byte1 = this.buffer[1] ?? 0;
      const fin = (byte0 & 0x80) !== 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < offset + 2) {
          break;
        }
        payloadLen = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.buffer.length < offset + 8) {
          break;
        }
        const bigLen = this.buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error('WebSocket frame length exceeds safe integer limit');
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      const maskLen = masked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (this.buffer.length < totalFrameLen) {
        break;
      }

      let payload: Buffer;
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
        const rawPayload = this.buffer.subarray(offset, offset + payloadLen);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = (rawPayload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
        }
      } else {
        payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      }

      this.buffer = this.buffer.subarray(totalFrameLen);
      frames.push({ fin, opcode, masked, payload });
    }

    return frames;
  }

  /** Clears buffered partial frame data. */
  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

/** Error thrown when an RFC 6455 HTTP upgrade fails with a non-101 status code. */
export class WebSocketUpgradeError extends Error {
  readonly statusCode: number;
  readonly responseBody: string;

  constructor(statusCode: number, message: string, responseBody = '') {
    super(message);
    this.name = 'WebSocketUpgradeError';
    this.statusCode = statusCode;
    this.responseBody = responseBody;
  }
}

/** Minimal WebSocket connection interface consumed by the Noise transport client. */
export interface NoiseWebSocket {
  readonly readyState: number;
  send(data: Uint8Array): Promise<void>;
  ping(): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: Uint8Array) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'close', listener: (code: number, reason: string) => void): this;
  off(event: 'message', listener: (data: Uint8Array) => void): this;
  off(event: 'error', listener: (error: Error) => void): this;
  off(event: 'close', listener: (code: number, reason: string) => void): this;
}

/** Options accepted by {@link connectNoiseWebSocket}. */
export interface ConnectNoiseWebSocketOptions {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly proxyId: string;
  readonly proxyRegistry?: ProxyRegistry;
  readonly timeoutMs?: number;
  readonly tlsOptions?: TransportTlsOptions;
  readonly redactor?: SecretRedactor;
}

const WS_READY_STATE_OPEN = 1;
const WS_READY_STATE_CLOSING = 2;
const WS_READY_STATE_CLOSED = 3;

function stripIpv6Brackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) {
    return host.slice(1, -1);
  }
  return host;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubProxyError(
  rawMessage: string,
  proxy: ProxyRecord | null,
  redactor: SecretRedactor,
): string {
  let scrubbed = redactor.redactString(rawMessage);
  if (proxy !== null && proxy.password !== null && proxy.password.length > 0) {
    const secrets = new Set<string>([proxy.password]);
    const encoded = encodeURIComponent(proxy.password);
    if (encoded.length > 0) {
      secrets.add(encoded);
    }
    const basicToken = Buffer.from(
      `${proxy.username ?? ''}:${proxy.password}`,
      'utf8',
    ).toString('base64');
    if (basicToken.length > 0) {
      secrets.add(basicToken);
    }
    for (const secret of Array.from(secrets).sort((a, b) => b.length - a.length)) {
      scrubbed = scrubbed.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED_VALUE);
    }
  }
  return scrubbed;
}

function normalizeTlsCa(
  ca: string | Buffer | ReadonlyArray<string | Buffer> | undefined,
): string | Buffer | Array<string | Buffer> | undefined {
  if (ca === undefined) {
    return undefined;
  }
  if (typeof ca === 'string' || Buffer.isBuffer(ca)) {
    return ca;
  }
  return Array.from(ca);
}

function buildBasicProxyAuth(proxy: ProxyRecord): string | undefined {
  if (proxy.username === null && proxy.password === null) {
    return undefined;
  }
  const token = Buffer.from(`${proxy.username ?? ''}:${proxy.password ?? ''}`, 'utf8').toString(
    'base64',
  );
  return `Basic ${token}`;
}

class NativeRfc6455Client extends EventEmitter implements NoiseWebSocket {
  private readonly socket: net.Socket;
  private readonly parser = new WsFrameParser();
  private state: number = WS_READY_STATE_OPEN;
  private closeEmitted = false;
  private fragmentOpcode: number | null = null;
  private fragmentChunks: Buffer[] = [];

  constructor(socket: net.Socket, initialHead: Buffer) {
    super();
    this.socket = socket;

    this.socket.on('data', (chunk: Buffer) => {
      this.handleData(chunk);
    });
    this.socket.on('error', (error: Error) => {
      if (this.state !== WS_READY_STATE_CLOSED) {
        this.emit('error', error);
      }
    });
    this.socket.on('close', () => {
      this.emitCloseOnce(1006, '');
    });

    if (initialHead.length > 0) {
      queueMicrotask(() => {
        if (this.state === WS_READY_STATE_OPEN) {
          this.handleData(initialHead);
        }
      });
    }
  }

  get readyState(): number {
    return this.state;
  }

  send(data: Uint8Array): Promise<void> {
    if (this.state !== WS_READY_STATE_OPEN || this.socket.destroyed) {
      return Promise.reject(new Error('WebSocket is not open'));
    }
    const frame = encodeWsFrame(WS_OPCODE.BINARY, data, true, true);
    return new Promise<void>((resolve, reject) => {
      this.socket.write(frame, (err) => {
        if (err !== undefined && err !== null) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  ping(): void {
    if (this.state !== WS_READY_STATE_OPEN || this.socket.destroyed) {
      return;
    }
    try {
      const frame = encodeWsFrame(WS_OPCODE.PING, new Uint8Array(0), true, true);
      this.socket.write(frame);
    } catch {
      // Ignore write failures on closing sockets.
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.state === WS_READY_STATE_CLOSED || this.state === WS_READY_STATE_CLOSING) {
      return;
    }
    this.state = WS_READY_STATE_CLOSING;
    try {
      const reasonBuf = Buffer.from(reason, 'utf8');
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      const frame = encodeWsFrame(WS_OPCODE.CLOSE, payload, true, true);
      if (!this.socket.destroyed) {
        this.socket.write(frame);
        this.socket.end();
      }
    } catch {
      // Ignore socket errors during shutdown.
    }
    this.socket.destroy();
    this.emitCloseOnce(code, reason);
  }

  private handleData(chunk: Buffer): void {
    let frames: WsParsedFrame[];
    try {
      frames = this.parser.push(chunk);
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.emit('error', err);
      this.close(1002, 'Protocol error');
      return;
    }

    for (const frame of frames) {
      if (frame.opcode === WS_OPCODE.PING) {
        if (this.state === WS_READY_STATE_OPEN && !this.socket.destroyed) {
          const pong = encodeWsFrame(WS_OPCODE.PONG, frame.payload, true, true);
          this.socket.write(pong);
        }
        continue;
      }
      if (frame.opcode === WS_OPCODE.PONG) {
        continue;
      }
      if (frame.opcode === WS_OPCODE.CLOSE) {
        let code = 1000;
        let reason = '';
        if (frame.payload.length >= 2) {
          code = frame.payload.readUInt16BE(0);
          reason = frame.payload.subarray(2).toString('utf8');
        }
        this.socket.destroy();
        this.emitCloseOnce(code, reason);
        return;
      }
      if (frame.opcode === WS_OPCODE.BINARY || frame.opcode === WS_OPCODE.TEXT) {
        if (frame.fin) {
          this.emit('message', new Uint8Array(frame.payload));
        } else {
          this.fragmentOpcode = frame.opcode;
          this.fragmentChunks = [frame.payload];
        }
        continue;
      }
      if (frame.opcode === WS_OPCODE.CONTINUATION && this.fragmentOpcode !== null) {
        this.fragmentChunks.push(frame.payload);
        if (frame.fin) {
          const combined = Buffer.concat(this.fragmentChunks);
          this.fragmentOpcode = null;
          this.fragmentChunks = [];
          this.emit('message', new Uint8Array(combined));
        }
      }
    }
  }

  private emitCloseOnce(code: number, reason: string): void {
    if (this.closeEmitted) {
      return;
    }
    this.closeEmitted = true;
    this.state = WS_READY_STATE_CLOSED;
    this.parser.reset();
    this.emit('close', code, reason);
  }
}

function establishProxyTunnel(
  proxy: ProxyRecord,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  redactor: SecretRedactor,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const authority = targetHost.includes(':')
      ? `[${targetHost}]:${targetPort}`
      : `${targetHost}:${targetPort}`;
    const headers: OutgoingHttpHeaders = { Host: authority };
    const proxyAuth = buildBasicProxyAuth(proxy);
    if (proxyAuth !== undefined) {
      headers['Proxy-Authorization'] = proxyAuth;
    }

    let settled = false;
    const req = http.request({
      hostname: stripIpv6Brackets(proxy.host),
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      headers,
      agent: false,
    });

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      req.destroy();
      reject(new Error(`Proxy CONNECT tunnel for WebSocket timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    req.on('error', (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(new Error(scrubProxyError(error.message, proxy, redactor)));
    });

    req.on('connect', (connectRes, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      const status = connectRes.statusCode ?? 0;
      if (status !== 200) {
        socket.destroy();
        reject(new WebSocketUpgradeError(status, `Proxy CONNECT failed with HTTP ${status}`));
        return;
      }
      if (head.length > 0) {
        socket.unshift(head);
      }
      resolve(socket);
    });

    req.end();
  });
}

function readSmallResponseBody(res: http.IncomingMessage): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    res.on('data', (chunk: Buffer | string) => {
      if (total > 8192) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      chunks.push(buf);
      total += buf.length;
    });
    res.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    res.on('error', () => {
      resolve('');
    });
  });
}

/**
 * Opens an RFC 6455 WebSocket connection using Node.js built-in sockets (`node:http`, `node:https`,
 * `node:tls`), supporting both direct connections and HTTP `CONNECT` proxy tunneling (fail-closed
 * on unknown `proxyId`) while preserving exact HTTP rejection status codes (`401`, `403`, `502`).
 */
export async function connectNoiseWebSocket(
  options: ConnectNoiseWebSocketOptions,
): Promise<NoiseWebSocket> {
  const parsed = new URL(options.url);
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`);
  }

  const redactor = options.redactor ?? new SecretRedactor();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const isSecure = parsed.protocol === 'wss:';
  const targetHost = stripIpv6Brackets(parsed.hostname);
  const targetPort =
    parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : isSecure ? 443 : 80;

  let proxy: ProxyRecord | null = null;
  let socksProxy: Socks5ProxyTarget | null = null;
  if (options.proxyId !== DEFAULT_PROXY_ID) {
    if (isSocks5ProxyUrl(options.proxyId)) {
      socksProxy = parseSocks5ProxyUrl(options.proxyId, redactor);
    } else {
      if (options.proxyRegistry === undefined) {
        throw notFoundError(`Assigned proxy "${options.proxyId}" cannot be resolved`);
      }
      proxy = await options.proxyRegistry.getProxyInternal(options.proxyId);
      if (proxy === null) {
        throw notFoundError(`Assigned proxy "${options.proxyId}" not found`);
      }
    }
  }

  let prebuiltSocket: net.Socket | undefined;
  if (socksProxy !== null || proxy !== null) {
    let tunnelSocket: net.Socket;
    if (socksProxy !== null) {
      tunnelSocket = await establishSocks5Tunnel({
        proxy: socksProxy,
        targetHost,
        targetPort,
        timeoutMs,
        redactor,
      });
    } else if (proxy !== null) {
      tunnelSocket = await establishProxyTunnel(
        proxy,
        targetHost,
        targetPort,
        timeoutMs,
        redactor,
      );
    } else {
      throw notFoundError(`Assigned proxy "${options.proxyId}" not found`);
    }
    if (isSecure) {
      const normalizedCa = normalizeTlsCa(options.tlsOptions?.ca);
      prebuiltSocket = tls.connect({
        socket: tunnelSocket,
        host: targetHost,
        rejectUnauthorized: options.tlsOptions?.rejectUnauthorized ?? true,
        ...(normalizedCa !== undefined ? { ca: normalizedCa } : {}),
        ...(net.isIP(targetHost) === 0 ? { servername: targetHost } : {}),
      });
    } else {
      prebuiltSocket = tunnelSocket;
    }
  }

  const secKey = crypto.randomBytes(16).toString('base64');
  const expectedAccept = computeWsAcceptKey(secKey);

  const reqHeaders: OutgoingHttpHeaders = {
    Host: parsed.host,
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': secKey,
    'Sec-WebSocket-Version': '13',
  };
  if (options.headers !== undefined) {
    for (const [k, v] of Object.entries(options.headers)) {
      reqHeaders[k] = v;
    }
  }

  return new Promise<NoiseWebSocket>((resolve, reject) => {
    let settled = false;
    const requestPath = `${parsed.pathname}${parsed.search}`;
    const normalizedCa = normalizeTlsCa(options.tlsOptions?.ca);

    const requestOptions: https.RequestOptions = {
      hostname: targetHost,
      port: targetPort,
      method: 'GET',
      path: requestPath,
      headers: reqHeaders,
      // Omit `agent` when `createConnection` is set so Node ClientRequest honors `prebuiltSocket`
      // (with `agent: false`, Node creates a fresh Agent and ignores `createConnection`, bypassing the tunnel).
      ...(prebuiltSocket !== undefined
        ? { createConnection: () => prebuiltSocket }
        : { agent: false }),
    };

    if (isSecure && prebuiltSocket === undefined) {
      requestOptions.rejectUnauthorized = options.tlsOptions?.rejectUnauthorized ?? true;
      if (normalizedCa !== undefined) {
        requestOptions.ca = normalizedCa;
      }
      if (net.isIP(targetHost) === 0) {
        requestOptions.servername = targetHost;
      }
    }

    const req = isSecure ? https.request(requestOptions) : http.request(requestOptions);

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      req.destroy();
      prebuiltSocket?.destroy();
      reject(new Error(`WebSocket upgrade timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    req.on('upgrade', (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);

      const acceptHeader = res.headers['sec-websocket-accept'];
      const actualAccept = Array.isArray(acceptHeader) ? acceptHeader[0] : acceptHeader;
      if (actualAccept !== expectedAccept) {
        socket.destroy();
        reject(new Error('Invalid Sec-WebSocket-Accept response header during WebSocket upgrade'));
        return;
      }

      resolve(new NativeRfc6455Client(socket, head));
    });

    req.on('response', (res) => {
      if (settled) {
        res.resume();
        return;
      }
      settled = true;
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      void readSmallResponseBody(res).then((body) => {
        prebuiltSocket?.destroy();
        reject(
          new WebSocketUpgradeError(
            status,
            `Unexpected server response: ${status}`,
            socksProxy !== null
              ? scrubSocks5ErrorMessage(body, socksProxy, redactor)
              : scrubProxyError(body, proxy, redactor),
          ),
        );
      });
    });

    req.on('error', (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      prebuiltSocket?.destroy();
      const scrubbed =
        socksProxy !== null
          ? scrubSocks5ErrorMessage(error.message, socksProxy, redactor)
          : scrubProxyError(error.message, proxy, redactor);
      reject(new Error(scrubbed));
    });

    req.end();
  });
}
