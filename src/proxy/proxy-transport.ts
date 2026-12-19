import http from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

import { notFoundError } from '../errors/station-error.ts';
import { REDACTED_VALUE, SecretRedactor, type StationLogger } from '../logger.ts';
import type { ProxyRegistry } from './proxy-registry.ts';
import type { ProbeTransport, ProbeTransportRequest, ProbeTransportResponse } from './proxy-tester.ts';
import {
  Socks5ConnectError,
  type Socks5ProxyTarget,
  establishSocks5Tunnel,
  isSocks5ProxyUrl,
  parseSocks5ProxyUrl,
  scrubSocks5ErrorMessage,
} from './socks5-client.ts';
import type { ProxyRecord } from './types.ts';

const DIRECT_PROXY_ID = 'direct';

/** Default per-request timeout in milliseconds for {@link ProxyTransport}. */
export const DEFAULT_TRANSPORT_TIMEOUT_MS = 10_000;

/** Default maximum response payload size in bytes accepted by {@link ProxyTransport}. */
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** Optional TLS verification settings for outbound HTTPS requests (e.g., local CA stubs). */
export interface TransportTlsOptions {
  readonly ca?: string | Buffer | ReadonlyArray<string | Buffer>;
  readonly rejectUnauthorized?: boolean;
}

/** Outbound HTTP/HTTPS request descriptor routed through {@link ProxyTransport}. */
export interface TransportRequest {
  readonly proxyId: string;
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Buffer;
  readonly timeoutMs?: number;
  readonly tlsOptions?: TransportTlsOptions;
}

/** Outbound request options when targeting a pre-resolved {@link ProxyRecord}. */
export type ProxyRecordTransportRequest = Omit<TransportRequest, 'proxyId'>;

/** Response returned by {@link ProxyTransport.request} and {@link ProxyTransport.requestViaProxyRecord}. */
export interface TransportResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: Buffer;
  readonly route: 'direct' | 'proxy';
  readonly proxyId: string | null;
}

/** Machine-readable failure codes emitted by {@link ProxyTransportError}. */
export type ProxyTransportErrorCode =
  | 'timeout'
  | 'proxy_connect_failed'
  | 'proxy_auth_failed'
  | 'network_error'
  | 'invalid_request'
  | 'response_too_large';

/** Options accepted by {@link ProxyTransportError}. */
export interface ProxyTransportErrorOptions {
  readonly code: ProxyTransportErrorCode;
  readonly statusCode?: number;
  readonly route: 'direct' | 'proxy';
  readonly proxyId: string | null;
  readonly cause?: unknown;
}

/**
 * Redacted transport error thrown on proxy authentication failure (`407`), `CONNECT` rejection,
 * network errors, timeouts, invalid target URLs, or oversized response bodies.
 */
export class ProxyTransportError extends Error {
  readonly code: ProxyTransportErrorCode;
  readonly statusCode: number | undefined;
  readonly route: 'direct' | 'proxy';
  readonly proxyId: string | null;

  constructor(message: string, options: ProxyTransportErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ProxyTransportError';
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.route = options.route;
    this.proxyId = options.proxyId;
  }
}

/** Construction options accepted by {@link ProxyTransport}. */
export interface ProxyTransportOptions {
  readonly proxyRegistry: ProxyRegistry;
  readonly logger?: StationLogger;
  readonly redactor?: SecretRedactor;
  readonly defaultTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly defaultTlsOptions?: TransportTlsOptions;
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

function buildBasicProxyAuthHeader(proxy: ProxyRecord): string | undefined {
  if (proxy.username === null && proxy.password === null) {
    return undefined;
  }
  const token = Buffer.from(`${proxy.username ?? ''}:${proxy.password ?? ''}`, 'utf8').toString(
    'base64',
  );
  return `Basic ${token}`;
}

function scrubTransportMessage(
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
    const sorted = Array.from(secrets).sort((left, right) => right.length - left.length);
    for (const secret of sorted) {
      scrubbed = scrubbed.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED_VALUE);
    }
  }
  return scrubbed;
}

function buildSanitizedHeaders(
  callerHeaders: Readonly<Record<string, string>> | undefined,
  targetHostHeader: string,
  bodyBuffer: Buffer | undefined,
  stripProxyHeaders: boolean,
): OutgoingHttpHeaders {
  const output: OutgoingHttpHeaders = {};
  let hasHost = false;
  let hasConnection = false;
  let hasContentLength = false;

  if (callerHeaders !== undefined) {
    for (const [key, value] of Object.entries(callerHeaders)) {
      const lower = key.toLowerCase();
      if (stripProxyHeaders && (lower === 'proxy-authorization' || lower === 'proxy-connection')) {
        continue;
      }
      if (lower === 'host') {
        hasHost = true;
      } else if (lower === 'connection') {
        hasConnection = true;
      } else if (lower === 'content-length') {
        hasContentLength = true;
      }
      output[key] = value;
    }
  }

  if (!hasHost) {
    output['Host'] = targetHostHeader;
  }
  if (!hasConnection) {
    output['Connection'] = 'close';
  }
  if (bodyBuffer !== undefined && !hasContentLength) {
    output['Content-Length'] = String(bodyBuffer.length);
  }

  return output;
}

function formatConnectAuthority(targetUrl: URL): {
  readonly authority: string;
  readonly targetHost: string;
  readonly targetPort: number;
} {
  const targetHost = stripIpv6Brackets(targetUrl.hostname);
  const targetPort =
    targetUrl.port.length > 0 ? Number.parseInt(targetUrl.port, 10) : 443;
  const authority = targetHost.includes(':')
    ? `[${targetHost}]:${targetPort}`
    : `${targetHost}:${targetPort}`;
  return { authority, targetHost, targetPort };
}

function normalizeBody(body: string | Buffer | undefined): Buffer | undefined {
  if (body === undefined) {
    return undefined;
  }
  return Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
}

function parseTargetUrl(
  rawUrl: string,
  route: 'direct' | 'proxy',
  proxyId: string | null,
  proxy: ProxyRecord | null,
  redactor: SecretRedactor,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProxyTransportError(
      scrubTransportMessage('Invalid target URL', proxy, redactor),
      {
        code: 'invalid_request',
        route,
        proxyId,
      },
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProxyTransportError(
      scrubTransportMessage(`Unsupported target URL protocol "${parsed.protocol}"`, proxy, redactor),
      {
        code: 'invalid_request',
        route,
        proxyId,
      },
    );
  }

  return parsed;
}

function resolveTimeoutMs(
  timeoutMs: number | undefined,
  defaultTimeoutMs: number,
  route: 'direct' | 'proxy',
  proxyId: string | null,
): number {
  const effective = timeoutMs ?? defaultTimeoutMs;
  if (!Number.isInteger(effective) || effective <= 0) {
    throw new ProxyTransportError('timeoutMs must be a positive integer', {
      code: 'invalid_request',
      route,
      proxyId,
    });
  }
  return effective;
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

function mergeTlsOptions(
  defaultOptions: TransportTlsOptions | undefined,
  requestOptions: TransportTlsOptions | undefined,
): TransportTlsOptions {
  const ca = requestOptions?.ca ?? defaultOptions?.ca;
  const rejectUnauthorized =
    requestOptions?.rejectUnauthorized ?? defaultOptions?.rejectUnauthorized ?? true;
  if (ca !== undefined) {
    return { ca, rejectUnauthorized };
  }
  return { rejectUnauthorized };
}

function normalizeResponseHeaders(
  headers: http.IncomingHttpHeaders,
): Readonly<Record<string, string | string[] | undefined>> {
  const copy: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    copy[key] = value;
  }
  return copy;
}

/**
 * Built-in Node.js HTTP/HTTPS outbound transport supporting:
 * - `"direct"` connections via `node:http` / `node:https` with zero proxy headers
 * - HTTP targets through registered HTTP proxies using absolute-URI request-target form
 * - HTTPS targets through registered HTTP proxies using `CONNECT` tunneling + TLS upgrade
 * - Fail-closed rejection of unknown `proxyId` (never silently falling back to `"direct"`)
 * - Strict timeout cleanup and mandatory secret redaction on all errors and logs
 */
export class ProxyTransport implements ProbeTransport {
  private readonly proxyRegistry: ProxyRegistry;
  private readonly logger: StationLogger | undefined;
  private readonly redactor: SecretRedactor;
  private readonly defaultTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly defaultTlsOptions: TransportTlsOptions | undefined;

  constructor(options: ProxyTransportOptions) {
    const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS;
    const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    if (!Number.isInteger(defaultTimeoutMs) || defaultTimeoutMs <= 0) {
      throw new Error(`defaultTimeoutMs must be a positive integer, got ${defaultTimeoutMs}`);
    }
    if (!Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
      throw new Error(`maxResponseBytes must be a positive integer, got ${maxResponseBytes}`);
    }

    this.proxyRegistry = options.proxyRegistry;
    this.logger = options.logger;
    this.redactor = options.redactor ?? options.logger?.redactor ?? new SecretRedactor();
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.maxResponseBytes = maxResponseBytes;
    this.defaultTlsOptions = options.defaultTlsOptions;
  }

  /** Returns the underlying {@link ProxyRegistry} for fail-closed WebSocket proxy resolution. */
  getProxyRegistry(): ProxyRegistry {
    return this.proxyRegistry;
  }

  /** Returns default TLS verification options configured on this transport, if any. */
  getDefaultTlsOptions(): TransportTlsOptions | undefined {
    return this.defaultTlsOptions;
  }

  /**
   * Executes an outbound HTTP or HTTPS request routed either directly (`proxyId === "direct"`)
   * or through a registered HTTP proxy looked up from {@link ProxyRegistry}.
   * Throws `StationError('not_found')` if a non-`"direct"` `proxyId` does not exist.
   */
  async request(req: TransportRequest): Promise<TransportResponse> {
    if (req.proxyId === DIRECT_PROXY_ID) {
      const targetUrl = parseTargetUrl(req.url, 'direct', null, null, this.redactor);
      const timeoutMs = resolveTimeoutMs(req.timeoutMs, this.defaultTimeoutMs, 'direct', null);
      const method = (req.method ?? 'GET').toUpperCase();
      const bodyBuffer = normalizeBody(req.body);
      const tlsOptions = mergeTlsOptions(this.defaultTlsOptions, req.tlsOptions);

      const response = await this.executeDirectRequest(
        targetUrl,
        method,
        req.headers,
        bodyBuffer,
        timeoutMs,
        tlsOptions,
      );

      this.logger?.debug('Completed direct transport request', {
        route: 'direct',
        method,
        targetHost: targetUrl.host,
        statusCode: response.statusCode,
      });

      return response;
    }

    if (isSocks5ProxyUrl(req.proxyId)) {
      const socksTarget = parseSocks5ProxyUrl(req.proxyId, this.redactor);
      return this.requestViaSocks5Target(socksTarget, req);
    }

    const proxy = await this.proxyRegistry.getProxyInternal(req.proxyId);
    if (proxy === null) {
      throw notFoundError(`Assigned proxy "${req.proxyId}" not found`);
    }

    return this.requestViaProxyRecord(proxy, req);
  }

  /**
   * Executes an outbound HTTP or HTTPS request through a pre-resolved {@link ProxyRecord}.
   */
  async requestViaProxyRecord(
    proxy: ProxyRecord,
    req: ProxyRecordTransportRequest,
  ): Promise<TransportResponse> {
    const targetUrl = parseTargetUrl(req.url, 'proxy', proxy.id, proxy, this.redactor);
    const timeoutMs = resolveTimeoutMs(req.timeoutMs, this.defaultTimeoutMs, 'proxy', proxy.id);
    const method = (req.method ?? 'GET').toUpperCase();
    const bodyBuffer = normalizeBody(req.body);
    const tlsOptions = mergeTlsOptions(this.defaultTlsOptions, req.tlsOptions);

    const response =
      targetUrl.protocol === 'https:'
        ? await this.executeHttpsViaProxy(
            proxy,
            targetUrl,
            method,
            req.headers,
            bodyBuffer,
            timeoutMs,
            tlsOptions,
          )
        : await this.executeHttpViaProxy(
            proxy,
            targetUrl,
            method,
            req.headers,
            bodyBuffer,
            timeoutMs,
          );

    this.logger?.debug('Completed proxied transport request', {
      route: 'proxy',
      proxyId: proxy.id,
      method,
      targetHost: targetUrl.host,
      statusCode: response.statusCode,
    });

    return response;
  }

  /**
   * Executes an outbound HTTP or HTTPS request through a parsed SOCKS5 proxy target.
   */
  async requestViaSocks5Target(
    socksProxy: Socks5ProxyTarget,
    req: ProxyRecordTransportRequest,
  ): Promise<TransportResponse> {
    const targetUrl = parseTargetUrl(req.url, 'proxy', socksProxy.url, null, this.redactor);
    const timeoutMs = resolveTimeoutMs(
      req.timeoutMs,
      this.defaultTimeoutMs,
      'proxy',
      socksProxy.url,
    );
    const method = (req.method ?? 'GET').toUpperCase();
    const bodyBuffer = normalizeBody(req.body);
    const tlsOptions = mergeTlsOptions(this.defaultTlsOptions, req.tlsOptions);

    const response = await this.executeViaSocks5(
      socksProxy,
      targetUrl,
      method,
      req.headers,
      bodyBuffer,
      timeoutMs,
      tlsOptions,
    );

    this.logger?.debug('Completed SOCKS5 proxied transport request', {
      route: 'proxy',
      proxyId: socksProxy.url,
      method,
      targetHost: targetUrl.host,
      statusCode: response.statusCode,
    });

    return response;
  }

  /**
   * Implements {@link ProbeTransport.executeProbe} so {@link ProxyTransport} serves directly
   * as the default probe transport for {@link ProxyTester}.
   */
  async executeProbe(request: ProbeTransportRequest): Promise<ProbeTransportResponse> {
    const response = await this.requestViaProxyRecord(request.proxy, {
      url: request.url,
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      timeoutMs: request.timeoutMs,
    });

    return {
      statusCode: response.statusCode,
      body: response.body.toString('utf8'),
    };
  }

  private executeDirectRequest(
    targetUrl: URL,
    method: string,
    callerHeaders: Readonly<Record<string, string>> | undefined,
    bodyBuffer: Buffer | undefined,
    timeoutMs: number,
    tlsOptions: TransportTlsOptions,
  ): Promise<TransportResponse> {
    return new Promise((resolve, reject) => {
      const headers = buildSanitizedHeaders(callerHeaders, targetUrl.host, bodyBuffer, true);
      const targetHost = stripIpv6Brackets(targetUrl.hostname);
      const defaultPort = targetUrl.protocol === 'https:' ? 443 : 80;
      const targetPort =
        targetUrl.port.length > 0 ? Number.parseInt(targetUrl.port, 10) : defaultPort;

      let settled = false;
      let activeRes: IncomingMessage | null = null;
      let activeReq: http.ClientRequest | null = null;

      const cleanup = (): void => {
        clearTimeout(timer);
      };

      const finishResolve = (response: TransportResponse): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(response);
      };

      const finishReject = (error: ProxyTransportError): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        activeReq?.destroy();
        activeRes?.destroy();
        reject(error);
      };

      const onResponse = (res: IncomingMessage): void => {
        activeRes = res;
        this.readResponseStream(
          res,
          'direct',
          null,
          null,
          finishResolve,
          finishReject,
        );
      };

      const timer = setTimeout(() => {
        finishReject(
          new ProxyTransportError(`Direct request timed out after ${timeoutMs}ms`, {
            code: 'timeout',
            route: 'direct',
            proxyId: null,
          }),
        );
      }, timeoutMs);
      timer.unref();

      const requestPath = `${targetUrl.pathname}${targetUrl.search}`;
      const normalizedCa = normalizeTlsCa(tlsOptions.ca);
      const req =
        targetUrl.protocol === 'https:'
          ? https.request(
              {
                hostname: targetHost,
                port: targetPort,
                method,
                path: requestPath,
                headers,
                agent: false,
                rejectUnauthorized: tlsOptions.rejectUnauthorized ?? true,
                ...(normalizedCa !== undefined ? { ca: normalizedCa } : {}),
                ...(net.isIP(targetHost) === 0 ? { servername: targetHost } : {}),
              },
              onResponse,
            )
          : http.request(
              {
                hostname: targetHost,
                port: targetPort,
                method,
                path: requestPath,
                headers,
                agent: false,
              },
              onResponse,
            );

      activeReq = req;

      req.on('error', (error: Error) => {
        finishReject(
          new ProxyTransportError(
            scrubTransportMessage(error.message, null, this.redactor),
            {
              code: 'network_error',
              route: 'direct',
              proxyId: null,
            },
          ),
        );
      });

      if (bodyBuffer !== undefined) {
        req.write(bodyBuffer);
      }
      req.end();
    });
  }

  private executeHttpViaProxy(
    proxy: ProxyRecord,
    targetUrl: URL,
    method: string,
    callerHeaders: Readonly<Record<string, string>> | undefined,
    bodyBuffer: Buffer | undefined,
    timeoutMs: number,
  ): Promise<TransportResponse> {
    return new Promise((resolve, reject) => {
      const headers = buildSanitizedHeaders(callerHeaders, targetUrl.host, bodyBuffer, true);
      headers['Host'] = targetUrl.host;

      const proxyAuth = buildBasicProxyAuthHeader(proxy);
      if (proxyAuth !== undefined) {
        headers['Proxy-Authorization'] = proxyAuth;
      }

      let settled = false;
      let activeRes: IncomingMessage | null = null;
      let activeReq: http.ClientRequest | null = null;

      const cleanup = (): void => {
        clearTimeout(timer);
      };

      const finishResolve = (response: TransportResponse): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(response);
      };

      const finishReject = (error: ProxyTransportError): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        activeReq?.destroy();
        activeRes?.destroy();
        reject(error);
      };

      const timer = setTimeout(() => {
        finishReject(
          new ProxyTransportError(`Proxy request timed out after ${timeoutMs}ms`, {
            code: 'timeout',
            route: 'proxy',
            proxyId: proxy.id,
          }),
        );
      }, timeoutMs);
      timer.unref();

      const absoluteUri = targetUrl.href;
      const req = http.request(
        {
          hostname: stripIpv6Brackets(proxy.host),
          port: proxy.port,
          method,
          path: absoluteUri,
          headers,
          agent: false,
        },
        (res) => {
          activeRes = res;
          if (res.statusCode === 407) {
            res.resume();
            finishReject(
              new ProxyTransportError('Proxy authentication failed (HTTP 407)', {
                code: 'proxy_auth_failed',
                statusCode: 407,
                route: 'proxy',
                proxyId: proxy.id,
              }),
            );
            return;
          }

          this.readResponseStream(
            res,
            'proxy',
            proxy.id,
            proxy,
            finishResolve,
            finishReject,
          );
        },
      );

      activeReq = req;

      req.on('error', (error: Error) => {
        finishReject(
          new ProxyTransportError(
            scrubTransportMessage(error.message, proxy, this.redactor),
            {
              code: 'network_error',
              route: 'proxy',
              proxyId: proxy.id,
            },
          ),
        );
      });

      if (bodyBuffer !== undefined) {
        req.write(bodyBuffer);
      }
      req.end();
    });
  }

  private executeHttpsViaProxy(
    proxy: ProxyRecord,
    targetUrl: URL,
    method: string,
    callerHeaders: Readonly<Record<string, string>> | undefined,
    bodyBuffer: Buffer | undefined,
    timeoutMs: number,
    tlsOptions: TransportTlsOptions,
  ): Promise<TransportResponse> {
    return new Promise((resolve, reject) => {
      const { authority, targetHost, targetPort } = formatConnectAuthority(targetUrl);
      const connectHeaders: OutgoingHttpHeaders = {
        Host: authority,
      };
      const proxyAuth = buildBasicProxyAuthHeader(proxy);
      if (proxyAuth !== undefined) {
        connectHeaders['Proxy-Authorization'] = proxyAuth;
      }

      let settled = false;
      let connectReq: http.ClientRequest | null = null;
      let tunnelSocket: net.Socket | null = null;
      let tlsSocket: tls.TLSSocket | null = null;
      let httpsReq: http.ClientRequest | null = null;
      let activeRes: IncomingMessage | null = null;

      const destroyAll = (): void => {
        activeRes?.destroy();
        httpsReq?.destroy();
        tlsSocket?.destroy();
        tunnelSocket?.destroy();
        connectReq?.destroy();
      };

      const finishResolve = (response: TransportResponse): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        tlsSocket?.destroy();
        tunnelSocket?.destroy();
        resolve(response);
      };

      const finishReject = (error: ProxyTransportError): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        destroyAll();
        reject(error);
      };

      const timer = setTimeout(() => {
        finishReject(
          new ProxyTransportError(`Proxy request timed out after ${timeoutMs}ms`, {
            code: 'timeout',
            route: 'proxy',
            proxyId: proxy.id,
          }),
        );
      }, timeoutMs);
      timer.unref();

      connectReq = http.request({
        hostname: stripIpv6Brackets(proxy.host),
        port: proxy.port,
        method: 'CONNECT',
        path: authority,
        headers: connectHeaders,
        agent: false,
      });

      connectReq.on('error', (error: Error) => {
        finishReject(
          new ProxyTransportError(
            scrubTransportMessage(error.message, proxy, this.redactor),
            {
              code: 'network_error',
              route: 'proxy',
              proxyId: proxy.id,
            },
          ),
        );
      });

      connectReq.on('connect', (connectRes, socket, head) => {
        tunnelSocket = socket;

        if (settled) {
          socket.destroy();
          return;
        }

        const connectStatus = connectRes.statusCode ?? 0;
        if (connectStatus !== 200) {
          socket.destroy();
          finishReject(
            new ProxyTransportError(`Proxy CONNECT tunnel failed with HTTP ${connectStatus}`, {
              code: connectStatus === 407 ? 'proxy_auth_failed' : 'proxy_connect_failed',
              statusCode: connectStatus,
              route: 'proxy',
              proxyId: proxy.id,
            }),
          );
          return;
        }

        if (head.length > 0) {
          socket.unshift(head);
        }

        socket.on('error', (error: Error) => {
          finishReject(
            new ProxyTransportError(
              scrubTransportMessage(error.message, proxy, this.redactor),
              {
                code: 'network_error',
                route: 'proxy',
                proxyId: proxy.id,
              },
            ),
          );
        });

        const normalizedCa = normalizeTlsCa(tlsOptions.ca);
        const upgraded = tls.connect({
          socket,
          host: targetHost,
          rejectUnauthorized: tlsOptions.rejectUnauthorized ?? true,
          ...(normalizedCa !== undefined ? { ca: normalizedCa } : {}),
          ...(net.isIP(targetHost) === 0 ? { servername: targetHost } : {}),
        });
        tlsSocket = upgraded;

        upgraded.on('error', (error: Error) => {
          finishReject(
            new ProxyTransportError(
              scrubTransportMessage(error.message, proxy, this.redactor),
              {
                code: 'network_error',
                route: 'proxy',
                proxyId: proxy.id,
              },
            ),
          );
        });

        const originHeaders = buildSanitizedHeaders(
          callerHeaders,
          targetUrl.host,
          bodyBuffer,
          true,
        );

        // Omit `agent` because `createConnection` is ignored when `agent: false` in Node ClientRequest;
        // omitting `agent` with `createConnection` already disables pooling and sets `Connection: close`.
        httpsReq = https.request(
          {
            hostname: targetHost,
            port: targetPort,
            method,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: originHeaders,
            createConnection: () => upgraded,
          },
          (res) => {
            activeRes = res;
            this.readResponseStream(
              res,
              'proxy',
              proxy.id,
              proxy,
              finishResolve,
              finishReject,
            );
          },
        );

        httpsReq.on('error', (error: Error) => {
          finishReject(
            new ProxyTransportError(
              scrubTransportMessage(error.message, proxy, this.redactor),
              {
                code: 'network_error',
                route: 'proxy',
                proxyId: proxy.id,
              },
            ),
          );
        });

        if (bodyBuffer !== undefined) {
          httpsReq.write(bodyBuffer);
        }
        httpsReq.end();
      });

      connectReq.end();
    });
  }

  private executeViaSocks5(
    socksProxy: Socks5ProxyTarget,
    targetUrl: URL,
    method: string,
    callerHeaders: Readonly<Record<string, string>> | undefined,
    bodyBuffer: Buffer | undefined,
    timeoutMs: number,
    tlsOptions: TransportTlsOptions,
  ): Promise<TransportResponse> {
    return new Promise((resolve, reject) => {
      const isHttps = targetUrl.protocol === 'https:';
      const targetHost = stripIpv6Brackets(targetUrl.hostname);
      const defaultPort = isHttps ? 443 : 80;
      const targetPort =
        targetUrl.port.length > 0 ? Number.parseInt(targetUrl.port, 10) : defaultPort;
      const startedAt = Date.now();

      let settled = false;
      let tunnelSocket: net.Socket | null = null;
      let tlsSocket: tls.TLSSocket | null = null;
      let activeReq: http.ClientRequest | null = null;
      let activeRes: IncomingMessage | null = null;

      const destroyAll = (): void => {
        activeRes?.destroy();
        activeReq?.destroy();
        tlsSocket?.destroy();
        tunnelSocket?.destroy();
      };

      const finishResolve = (response: TransportResponse): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        tlsSocket?.destroy();
        tunnelSocket?.destroy();
        resolve(response);
      };

      const finishReject = (error: ProxyTransportError): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        destroyAll();
        reject(error);
      };

      const timer = setTimeout(() => {
        finishReject(
          new ProxyTransportError(`SOCKS5 proxy request timed out after ${timeoutMs}ms`, {
            code: 'timeout',
            route: 'proxy',
            proxyId: socksProxy.url,
          }),
        );
      }, timeoutMs);
      timer.unref();

      const remainingTimeout = Math.max(1, timeoutMs - (Date.now() - startedAt));
      void establishSocks5Tunnel({
        proxy: socksProxy,
        targetHost,
        targetPort,
        timeoutMs: remainingTimeout,
        redactor: this.redactor,
      })
        .then((rawSocket) => {
          tunnelSocket = rawSocket;
          if (settled) {
            rawSocket.destroy();
            return;
          }

          rawSocket.on('error', (error: Error) => {
            finishReject(
              new ProxyTransportError(
                scrubSocks5ErrorMessage(error.message, socksProxy, this.redactor),
                {
                  code: 'network_error',
                  route: 'proxy',
                  proxyId: socksProxy.url,
                },
              ),
            );
          });

          let connectionSocket: net.Socket = rawSocket;
          if (isHttps) {
            const normalizedCa = normalizeTlsCa(tlsOptions.ca);
            const upgraded = tls.connect({
              socket: rawSocket,
              host: targetHost,
              rejectUnauthorized: tlsOptions.rejectUnauthorized ?? true,
              ...(normalizedCa !== undefined ? { ca: normalizedCa } : {}),
              ...(net.isIP(targetHost) === 0 ? { servername: targetHost } : {}),
            });
            tlsSocket = upgraded;
            upgraded.on('error', (error: Error) => {
              finishReject(
                new ProxyTransportError(
                  scrubSocks5ErrorMessage(error.message, socksProxy, this.redactor),
                  {
                    code: 'network_error',
                    route: 'proxy',
                    proxyId: socksProxy.url,
                  },
                ),
              );
            });
            connectionSocket = upgraded;
          }

          const originHeaders = buildSanitizedHeaders(
            callerHeaders,
            targetUrl.host,
            bodyBuffer,
            true,
          );

          const reqOptions: https.RequestOptions = {
            hostname: targetHost,
            port: targetPort,
            method,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: originHeaders,
            createConnection: () => connectionSocket,
          };
          const onResponse = (res: IncomingMessage): void => {
            activeRes = res;
            this.readResponseStream(
              res,
              'proxy',
              socksProxy.url,
              null,
              finishResolve,
              finishReject,
            );
          };
          // Omit `agent` because `createConnection` is ignored when `agent: false` in Node ClientRequest.
          activeReq = isHttps
            ? https.request(reqOptions, onResponse)
            : http.request(reqOptions, onResponse);

          activeReq.on('error', (error: Error) => {
            finishReject(
              new ProxyTransportError(
                scrubSocks5ErrorMessage(error.message, socksProxy, this.redactor),
                {
                  code: 'network_error',
                  route: 'proxy',
                  proxyId: socksProxy.url,
                },
              ),
            );
          });

          if (bodyBuffer !== undefined) {
            activeReq.write(bodyBuffer);
          }
          activeReq.end();
        })
        .catch((error: unknown) => {
          if (error instanceof Socks5ConnectError) {
            const mappedCode =
              error.code === 'timeout'
                ? 'timeout'
                : error.code === 'proxy_auth_failed'
                  ? 'proxy_auth_failed'
                  : error.code === 'proxy_connect_failed'
                    ? 'proxy_connect_failed'
                    : error.code === 'invalid_request'
                      ? 'invalid_request'
                      : 'network_error';
            finishReject(
              new ProxyTransportError(
                scrubSocks5ErrorMessage(error.message, socksProxy, this.redactor),
                {
                  code: mappedCode,
                  route: 'proxy',
                  proxyId: socksProxy.url,
                  cause: error,
                },
              ),
            );
            return;
          }
          const rawMsg = error instanceof Error ? error.message : String(error);
          finishReject(
            new ProxyTransportError(
              scrubSocks5ErrorMessage(rawMsg, socksProxy, this.redactor),
              {
                code: 'network_error',
                route: 'proxy',
                proxyId: socksProxy.url,
                cause: error,
              },
            ),
          );
        });
    });
  }

  private readResponseStream(
    res: IncomingMessage,
    route: 'direct' | 'proxy',
    proxyId: string | null,
    proxy: ProxyRecord | null,
    onResolve: (response: TransportResponse) => void,
    onReject: (error: ProxyTransportError) => void,
  ): void {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    res.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > this.maxResponseBytes) {
        onReject(
          new ProxyTransportError('Transport response exceeded maximum allowed size', {
            code: 'response_too_large',
            route,
            proxyId,
          }),
        );
        return;
      }
      chunks.push(chunk);
    });

    res.on('end', () => {
      onResolve({
        statusCode: res.statusCode ?? 0,
        headers: normalizeResponseHeaders(res.headers),
        body: Buffer.concat(chunks),
        route,
        proxyId,
      });
    });

    res.on('error', (error: Error) => {
      onReject(
        new ProxyTransportError(
          scrubTransportMessage(error.message, proxy, this.redactor),
          {
            code: 'network_error',
            route,
            proxyId,
          },
        ),
      );
    });
  }
}
