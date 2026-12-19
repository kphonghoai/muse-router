import net from 'node:net';

import { REDACTED_VALUE, SecretRedactor } from '../logger.ts';

const SOCKS_VERSION = 0x05;
const SOCKS_AUTH_NONE = 0x00;
const SOCKS_AUTH_USERPASS = 0x02;
const SOCKS_AUTH_NO_ACCEPTABLE = 0xff;
const SOCKS_AUTH_USERPASS_VERSION = 0x01;
const SOCKS_CMD_CONNECT = 0x01;
const SOCKS_ATYP_IPV4 = 0x01;
const SOCKS_ATYP_DOMAIN = 0x03;
const SOCKS_ATYP_IPV6 = 0x04;

const DEFAULT_SOCKS5_TUNNEL_TIMEOUT_MS = 10_000;
const DEFAULT_SOCKS5_HEALTH_TIMEOUT_MS = 2_000;

const SOCKS5_REPLY_MESSAGES: Readonly<Record<number, string>> = {
  0x01: 'general SOCKS server failure',
  0x02: 'connection not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused by destination host',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
};

/** Parsed SOCKS5 proxy endpoint descriptor (`socks5://` or `socks5h://`). */
export interface Socks5ProxyTarget {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly username: string | null;
  readonly password: string | null;
}

/** Machine-readable failure classification emitted by {@link Socks5ConnectError}. */
export type Socks5ConnectErrorCode =
  | 'timeout'
  | 'proxy_connect_failed'
  | 'proxy_auth_failed'
  | 'network_error'
  | 'invalid_request';

/** Construction options accepted by {@link Socks5ConnectError}. */
export interface Socks5ConnectErrorOptions {
  readonly code: Socks5ConnectErrorCode;
  readonly replyCode?: number;
  readonly cause?: unknown;
}

/** Redacted error thrown when SOCKS5 parsing, authentication, or tunneling fails. */
export class Socks5ConnectError extends Error {
  readonly code: Socks5ConnectErrorCode;
  readonly replyCode: number | undefined;

  constructor(message: string, options: Socks5ConnectErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'Socks5ConnectError';
    this.code = options.code;
    this.replyCode = options.replyCode;
  }
}

/** Options accepted by {@link establishSocks5Tunnel}. */
export interface EstablishSocks5TunnelOptions {
  readonly proxy: Socks5ProxyTarget;
  readonly targetHost: string;
  readonly targetPort: number;
  readonly timeoutMs?: number;
  readonly redactor?: SecretRedactor;
}

/** Result returned by {@link checkSocks5Health}. */
export interface Socks5HealthCheckResult {
  readonly healthy: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}

function stripIpv6Brackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) {
    return host.slice(1, -1);
  }
  return host;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Scrubs SOCKS5 credentials and registered secrets from diagnostic/error messages. */
export function scrubSocks5ErrorMessage(
  rawMessage: string,
  target: Socks5ProxyTarget | null,
  redactor: SecretRedactor = new SecretRedactor(),
): string {
  let scrubbed = redactor.redactString(rawMessage);
  if (target !== null && target.password !== null && target.password.length > 0) {
    const secrets = new Set<string>([target.password]);
    const encoded = encodeURIComponent(target.password);
    if (encoded.length > 0) {
      secrets.add(encoded);
    }
    const sorted = Array.from(secrets).sort((left, right) => right.length - left.length);
    for (const secret of sorted) {
      scrubbed = scrubbed.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED_VALUE);
    }
  }
  return scrubbed;
}

/** Returns `true` when `raw` uses a `socks5://` or `socks5h://` scheme. */
export function isSocks5ProxyUrl(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return lower.startsWith('socks5://') || lower.startsWith('socks5h://');
}

/** Parses and validates a `socks5://` (or `socks5h://`) proxy URL into a {@link Socks5ProxyTarget}. */
export function parseSocks5ProxyUrl(
  rawUrl: string,
  redactor: SecretRedactor = new SecretRedactor(),
): Socks5ProxyTarget {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Socks5ConnectError('Invalid SOCKS5 proxy URL', {
      code: 'invalid_request',
    });
  }

  if (parsed.protocol !== 'socks5:' && parsed.protocol !== 'socks5h:') {
    throw new Socks5ConnectError(`Unsupported SOCKS5 proxy protocol "${parsed.protocol}"`, {
      code: 'invalid_request',
    });
  }

  const host = stripIpv6Brackets(parsed.hostname.trim());
  if (host.length === 0) {
    throw new Socks5ConnectError('SOCKS5 proxy URL is missing hostname', {
      code: 'invalid_request',
    });
  }

  const port = parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 1080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Socks5ConnectError('SOCKS5 proxy port must be between 1 and 65535', {
      code: 'invalid_request',
    });
  }

  const username = parsed.username.length > 0 ? decodeURIComponent(parsed.username) : null;
  const password = parsed.password.length > 0 ? decodeURIComponent(parsed.password) : null;
  const normalizedHost = host.includes(':') ? `[${host}]` : host;

  const target: Socks5ProxyTarget = {
    url: `${parsed.protocol}//${normalizedHost}:${port}`,
    host,
    port,
    username,
    password,
  };

  if (username !== null && Buffer.byteLength(username, 'utf8') > 255) {
    throw new Socks5ConnectError(
      scrubSocks5ErrorMessage('SOCKS5 username exceeds 255 bytes', target, redactor),
      { code: 'invalid_request' },
    );
  }
  if (password !== null && Buffer.byteLength(password, 'utf8') > 255) {
    throw new Socks5ConnectError(
      scrubSocks5ErrorMessage('SOCKS5 password exceeds 255 bytes', target, redactor),
      { code: 'invalid_request' },
    );
  }

  return target;
}

function encodeIpv4Bytes(ip: string): Buffer {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    throw new Socks5ConnectError(`Invalid IPv4 target host "${ip}"`, { code: 'invalid_request' });
  }
  const out = Buffer.allocUnsafe(4);
  for (let i = 0; i < 4; i += 1) {
    const octet = Number.parseInt(parts[i] ?? '', 10);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      throw new Socks5ConnectError(`Invalid IPv4 target host "${ip}"`, { code: 'invalid_request' });
    }
    out[i] = octet;
  }
  return out;
}

function encodeIpv6Bytes(ip: string): Buffer {
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx === -1 ? ip : ip.slice(0, zoneIdx);
  const halves = clean.split('::');
  if (halves.length > 2) {
    throw new Socks5ConnectError(`Invalid IPv6 target host "${ip}"`, { code: 'invalid_request' });
  }

  const parseGroups = (segment: string): number[] => {
    if (segment.length === 0) {
      return [];
    }
    const items = segment.split(':');
    const groups: number[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const token = items[i] ?? '';
      if (token.includes('.') && i === items.length - 1) {
        const ipv4 = encodeIpv4Bytes(token);
        groups.push(ipv4.readUInt16BE(0), ipv4.readUInt16BE(2));
      } else {
        const value = Number.parseInt(token, 16);
        if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
          throw new Socks5ConnectError(`Invalid IPv6 target host "${ip}"`, {
            code: 'invalid_request',
          });
        }
        groups.push(value);
      }
    }
    return groups;
  };

  const left = parseGroups(halves[0] ?? '');
  const right = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) {
    throw new Socks5ConnectError(`Invalid IPv6 target host "${ip}"`, { code: 'invalid_request' });
  }

  const allGroups =
    halves.length === 2
      ? [...left, ...new Array<number>(missing).fill(0), ...right]
      : left;
  const out = Buffer.allocUnsafe(16);
  for (let i = 0; i < 8; i += 1) {
    out.writeUInt16BE(allGroups[i] ?? 0, i * 2);
  }
  return out;
}

function buildConnectRequestFrame(targetHost: string, targetPort: number): Buffer {
  const cleanHost = stripIpv6Brackets(targetHost.trim());
  if (cleanHost.length === 0) {
    throw new Socks5ConnectError('Target host must not be empty', { code: 'invalid_request' });
  }
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Socks5ConnectError(`Target port must be between 1 and 65535, got ${targetPort}`, {
      code: 'invalid_request',
    });
  }

  const ipFamily = net.isIP(cleanHost);
  let atyp: number;
  let addrPayload: Buffer;
  if (ipFamily === 4) {
    atyp = SOCKS_ATYP_IPV4;
    addrPayload = encodeIpv4Bytes(cleanHost);
  } else if (ipFamily === 6) {
    atyp = SOCKS_ATYP_IPV6;
    addrPayload = encodeIpv6Bytes(cleanHost);
  } else {
    const domainBuf = Buffer.from(cleanHost, 'utf8');
    if (domainBuf.length > 255) {
      throw new Socks5ConnectError('Target hostname exceeds 255 bytes for SOCKS5 CONNECT', {
        code: 'invalid_request',
      });
    }
    atyp = SOCKS_ATYP_DOMAIN;
    addrPayload = Buffer.concat([Buffer.from([domainBuf.length]), domainBuf]);
  }

  const header = Buffer.from([SOCKS_VERSION, SOCKS_CMD_CONNECT, 0x00, atyp]);
  const portBuf = Buffer.allocUnsafe(2);
  portBuf.writeUInt16BE(targetPort, 0);
  return Buffer.concat([header, addrPayload, portBuf]);
}

class SocketByteReader {
  private readonly socket: net.Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private closedError: Error | null = null;
  private waiter: {
    readonly needed: number;
    readonly resolve: (data: Buffer) => void;
    readonly reject: (err: Error) => void;
  } | null = null;

  private readonly onData = (chunk: Buffer): void => {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.tryFlush();
  };

  private readonly onError = (error: Error): void => {
    this.failPending(error);
  };

  private readonly onClose = (): void => {
    this.failPending(new Error('SOCKS5 socket closed unexpectedly during handshake'));
  };

  constructor(socket: net.Socket) {
    this.socket = socket;
    this.socket.on('data', this.onData);
    this.socket.on('error', this.onError);
    this.socket.on('close', this.onClose);
  }

  readExact(byteCount: number): Promise<Buffer> {
    if (byteCount <= 0) {
      return Promise.resolve(Buffer.alloc(0));
    }
    if (this.buffer.length >= byteCount) {
      const slice = Buffer.from(this.buffer.subarray(0, byteCount));
      this.buffer = this.buffer.subarray(byteCount);
      return Promise.resolve(slice);
    }
    if (this.closedError !== null) {
      return Promise.reject(this.closedError);
    }
    return new Promise<Buffer>((resolve, reject) => {
      this.waiter = { needed: byteCount, resolve, reject };
    });
  }

  detach(): void {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
    if (this.buffer.length > 0 && !this.socket.destroyed) {
      const leftover = this.buffer;
      this.buffer = Buffer.alloc(0);
      this.socket.unshift(leftover);
    }
  }

  private tryFlush(): void {
    if (this.waiter === null || this.buffer.length < this.waiter.needed) {
      return;
    }
    const { needed, resolve } = this.waiter;
    this.waiter = null;
    const slice = Buffer.from(this.buffer.subarray(0, needed));
    this.buffer = this.buffer.subarray(needed);
    resolve(slice);
  }

  private failPending(error: Error): void {
    if (this.closedError === null) {
      this.closedError = error;
    }
    if (this.waiter !== null) {
      const { reject } = this.waiter;
      this.waiter = null;
      reject(error);
    }
  }
}

function writeAll(socket: net.Socket, payload: Buffer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (socket.destroyed) {
      reject(new Error('SOCKS5 socket destroyed before write'));
      return;
    }
    socket.write(payload, (error) => {
      if (error !== undefined && error !== null) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function negotiateSocks5Greeting(
  socket: net.Socket,
  reader: SocketByteReader,
  proxy: Socks5ProxyTarget,
): Promise<void> {
  const hasCredentials = proxy.username !== null || proxy.password !== null;
  const greeting = hasCredentials
    ? Buffer.from([SOCKS_VERSION, 2, SOCKS_AUTH_NONE, SOCKS_AUTH_USERPASS])
    : Buffer.from([SOCKS_VERSION, 1, SOCKS_AUTH_NONE]);

  await writeAll(socket, greeting);
  const methodReply = await reader.readExact(2);
  if (methodReply[0] !== SOCKS_VERSION) {
    throw new Socks5ConnectError(`Invalid SOCKS5 greeting version (${methodReply[0] ?? -1})`, {
      code: 'proxy_connect_failed',
    });
  }

  const chosenMethod = methodReply[1];
  if (chosenMethod === SOCKS_AUTH_NO_ACCEPTABLE) {
    throw new Socks5ConnectError('SOCKS5 proxy rejected authentication methods', {
      code: 'proxy_auth_failed',
    });
  }

  if (chosenMethod === SOCKS_AUTH_USERPASS) {
    if (!hasCredentials) {
      throw new Socks5ConnectError('SOCKS5 proxy requires username/password authentication', {
        code: 'proxy_auth_failed',
      });
    }
    const userBuf = Buffer.from(proxy.username ?? '', 'utf8');
    const passBuf = Buffer.from(proxy.password ?? '', 'utf8');
    const authFrame = Buffer.concat([
      Buffer.from([SOCKS_AUTH_USERPASS_VERSION, userBuf.length]),
      userBuf,
      Buffer.from([passBuf.length]),
      passBuf,
    ]);
    await writeAll(socket, authFrame);
    const authReply = await reader.readExact(2);
    if (authReply[1] !== 0x00) {
      throw new Socks5ConnectError('SOCKS5 username/password authentication failed', {
        code: 'proxy_auth_failed',
      });
    }
    return;
  }

  if (chosenMethod !== SOCKS_AUTH_NONE) {
    throw new Socks5ConnectError(`Unsupported SOCKS5 authentication method (${chosenMethod ?? -1})`, {
      code: 'proxy_auth_failed',
    });
  }
}

function connectTcpSocket(
  host: string,
  port: number,
  timeoutMs: number,
  proxy: Socks5ProxyTarget,
  redactor: SecretRedactor,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({
      host: stripIpv6Brackets(host),
      port,
    });

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      reject(
        new Socks5ConnectError(`SOCKS5 connection timed out after ${timeoutMs}ms`, {
          code: 'timeout',
        }),
      );
    }, timeoutMs);
    timer.unref();

    socket.once('connect', () => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });

    socket.once('error', (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(
        new Socks5ConnectError(scrubSocks5ErrorMessage(error.message, proxy, redactor), {
          code: 'network_error',
          cause: error,
        }),
      );
    });
  });
}

/**
 * Establishes a connected TCP tunnel to `targetHost:targetPort` through a SOCKS5 proxy
 * using RFC 1928 (`CONNECT` with remote domain resolution) and optional RFC 1929 auth.
 */
export async function establishSocks5Tunnel(
  options: EstablishSocks5TunnelOptions,
): Promise<net.Socket> {
  const redactor = options.redactor ?? new SecretRedactor();
  const timeoutMs = options.timeoutMs ?? DEFAULT_SOCKS5_TUNNEL_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Socks5ConnectError('timeoutMs must be a positive integer', {
      code: 'invalid_request',
    });
  }

  const connectFrame = buildConnectRequestFrame(options.targetHost, options.targetPort);
  const startedAt = Date.now();
  const socket = await connectTcpSocket(
    options.proxy.host,
    options.proxy.port,
    timeoutMs,
    options.proxy,
    redactor,
  );
  const reader = new SocketByteReader(socket);

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
    const handshakePromise = (async () => {
      await negotiateSocks5Greeting(socket, reader, options.proxy);
      await writeAll(socket, connectFrame);

      const replyHeader = await reader.readExact(4);
      if (replyHeader[0] !== SOCKS_VERSION) {
        throw new Socks5ConnectError(
          `Invalid SOCKS5 CONNECT reply version (${replyHeader[0] ?? -1})`,
          { code: 'proxy_connect_failed' },
        );
      }

      const replyCode = replyHeader[1] ?? 0xff;
      const atyp = replyHeader[3] ?? 0;

      if (atyp === SOCKS_ATYP_IPV4) {
        await reader.readExact(6);
      } else if (atyp === SOCKS_ATYP_IPV6) {
        await reader.readExact(18);
      } else if (atyp === SOCKS_ATYP_DOMAIN) {
        const lenBuf = await reader.readExact(1);
        const domainLen = lenBuf[0] ?? 0;
        await reader.readExact(domainLen + 2);
      } else if (replyCode === 0x00) {
        throw new Socks5ConnectError(`Unsupported SOCKS5 reply ATYP (${atyp})`, {
          code: 'proxy_connect_failed',
        });
      }

      if (replyCode !== 0x00) {
        const reason = SOCKS5_REPLY_MESSAGES[replyCode] ?? `reply code 0x${replyCode.toString(16)}`;
        throw new Socks5ConnectError(`SOCKS5 CONNECT failed: ${reason}`, {
          code: 'proxy_connect_failed',
          replyCode,
        });
      }
    })();

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        socket.destroy();
        reject(
          new Socks5ConnectError(`SOCKS5 handshake timed out after ${timeoutMs}ms`, {
            code: 'timeout',
          }),
        );
      }, remainingMs);
      timer.unref();
    });

    await Promise.race([handshakePromise, timeoutPromise]);
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }

    reader.detach();
    return socket;
  } catch (error: unknown) {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    reader.detach();
    socket.destroy();
    if (error instanceof Socks5ConnectError) {
      throw error;
    }
    const rawMsg = error instanceof Error ? error.message : String(error);
    throw new Socks5ConnectError(scrubSocks5ErrorMessage(rawMsg, options.proxy, redactor), {
      code: 'network_error',
      cause: error,
    });
  }
}

/**
 * Executes a fast pre-flight SOCKS5 health probe (TCP connect + SOCKS5 greeting/auth)
 * against a `socks5://` proxy endpoint without hitting external upstream hosts.
 */
export async function checkSocks5Health(
  proxyUrlOrTarget: string | Socks5ProxyTarget,
  timeoutMs: number = DEFAULT_SOCKS5_HEALTH_TIMEOUT_MS,
  redactor: SecretRedactor = new SecretRedactor(),
): Promise<Socks5HealthCheckResult> {
  const startedAt = Date.now();
  let target: Socks5ProxyTarget;
  try {
    target =
      typeof proxyUrlOrTarget === 'string'
        ? parseSocks5ProxyUrl(proxyUrlOrTarget, redactor)
        : proxyUrlOrTarget;
  } catch (error: unknown) {
    return {
      healthy: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let socket: net.Socket | null = null;
  let reader: SocketByteReader | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    socket = await connectTcpSocket(target.host, target.port, timeoutMs, target, redactor);
    reader = new SocketByteReader(socket);
    const activeSocket = socket;
    const activeReader = reader;

    const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        activeSocket.destroy();
        reject(
          new Socks5ConnectError(`SOCKS5 health check timed out after ${timeoutMs}ms`, {
            code: 'timeout',
          }),
        );
      }, remainingMs);
      timer.unref();
    });

    await Promise.race([negotiateSocks5Greeting(activeSocket, activeReader, target), timeoutPromise]);
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    activeReader.detach();
    activeSocket.destroy();
    return {
      healthy: true,
      latencyMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (error: unknown) {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    reader?.detach();
    socket?.destroy();
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      healthy: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      error: scrubSocks5ErrorMessage(rawMsg, target, redactor),
    };
  }
}
