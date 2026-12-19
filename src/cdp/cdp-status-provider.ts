import http from 'node:http';
import https from 'node:https';

import { DEFAULT_CDP_PROBE_TIMEOUT_MS } from '../config.ts';
import type { StationLogger } from '../logger.ts';

/** Supported Chrome DevTools Protocol (CDP) availability states reported on `/admin/api/dashboard`. */
export type CdpStatusValue = 'running' | 'stopped' | 'unavailable';

/** Passive CDP availability payload returned by {@link CdpStatusProvider.getStatus}. */
export interface CdpStatus {
  readonly status: CdpStatusValue;
}

/**
 * Passive boundary for probing an optional local Chrome/Chromium CDP HTTP endpoint.
 *
 * Review Finding 44 operational prerequisites & degraded-mode contract:
 * - Chrome/Chromium is not bundled with Windows Server 2019 and is not launched or managed by
 *   Muse Station.
 * - Any future live Chrome-assisted deployment must launch Chrome/Chromium with:
 *   1. A dedicated isolated loopback CDP port (recommended `--remote-debugging-port=18622`
 *      and `--remote-debugging-address=127.0.0.1`), separate from Muse Station's HTTP port
 *      (`18610`) and other local services or browser instances.
 *   2. A dedicated `--user-data-dir` strictly inside the Muse Station workspace
 *      (for example `storage/chrome-profile`, covered by `.gitignore`).
 *   3. `MUSE_STATION_CDP_ENDPOINT=http://127.0.0.1:18622` configured at runtime.
 * - Graceful degraded mode: when `cdpEndpoint` is `null` (unconfigured) or Chrome is not
 *   running, Muse Station continues serving all `/v1/*` and `/admin/api/*` endpoints normally
 *   while reporting `cdp.status` as `"unavailable"` or `"stopped"` without throwing.
 */
export interface CdpStatusProvider {
  getStatus(): Promise<CdpStatus>;
}

/** Raw HTTP response returned by a {@link CdpHttpProbe} function. */
export interface CdpProbeResponse {
  readonly statusCode: number;
  readonly body: string;
}

/** Injectable low-level HTTP GET probe used by {@link HttpCdpStatusProvider}. */
export type CdpHttpProbe = (url: string, timeoutMs: number) => Promise<CdpProbeResponse>;

/** Configuration options accepted by {@link HttpCdpStatusProvider}. */
export interface HttpCdpStatusProviderOptions {
  readonly endpoint: string | null;
  readonly timeoutMs?: number;
  readonly logger?: StationLogger;
  readonly probe?: CdpHttpProbe;
}

const MAX_CDP_RESPONSE_BYTES = 64 * 1024;

function validatePositiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Resolves the Chrome CDP version probe URL from a configured endpoint.
 * Appends `/json/version` when the endpoint targets the root path and preserves
 * explicit non-root paths verbatim.
 */
export function resolveCdpProbeUrl(endpoint: string): string {
  const parsed = new URL(endpoint.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported CDP endpoint protocol: ${parsed.protocol}`);
  }
  if (parsed.pathname === '' || parsed.pathname === '/') {
    parsed.pathname = '/json/version';
  }
  return parsed.toString();
}

function defaultCdpHttpProbe(url: string, timeoutMs: number): Promise<CdpProbeResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;
    let settled = false;

    const finishResolve = (response: CdpProbeResponse): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(hardTimer);
      resolve(response);
    };

    const finishReject = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(hardTimer);
      reject(error);
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Connection: 'close',
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          totalBytes += buf.length;
          if (totalBytes > MAX_CDP_RESPONSE_BYTES) {
            req.destroy();
            res.destroy();
            finishReject(new Error('CDP probe response exceeded maximum size'));
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          finishResolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });

        res.on('error', (error: Error) => {
          finishReject(error);
        });
      },
    );

    const hardTimer = setTimeout(() => {
      req.destroy(new Error(`CDP probe timed out after ${timeoutMs}ms`));
      finishReject(new Error(`CDP probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    hardTimer.unref();

    req.on('error', (error: Error) => {
      finishReject(error);
    });

    req.end();
  });
}

/**
 * Passive HTTP {@link CdpStatusProvider} that probes `${endpoint}/json/version`
 * with a short bounded timeout and never throws into callers (Review Finding 44).
 */
export class HttpCdpStatusProvider implements CdpStatusProvider {
  private readonly endpoint: string | null;
  private readonly timeoutMs: number;
  private readonly logger: StationLogger | undefined;
  private readonly probe: CdpHttpProbe;

  constructor(options: HttpCdpStatusProviderOptions) {
    const rawEndpoint = options.endpoint;
    this.endpoint =
      rawEndpoint === null || rawEndpoint.trim().length === 0 ? null : rawEndpoint.trim();
    this.timeoutMs = validatePositiveInt(
      'timeoutMs',
      options.timeoutMs ?? DEFAULT_CDP_PROBE_TIMEOUT_MS,
    );
    this.logger = options.logger;
    this.probe = options.probe ?? defaultCdpHttpProbe;
  }

  /**
   * Probes the configured CDP endpoint and returns:
   * - `{ status: "unavailable" }` when `endpoint` is `null` (zero network activity)
   * - `{ status: "running" }` on HTTP `200` with valid JSON containing `webSocketDebuggerUrl` or `Browser`
   * - `{ status: "stopped" }` on any connection refusal, timeout, non-200 status, or invalid payload
   */
  async getStatus(): Promise<CdpStatus> {
    if (this.endpoint === null) {
      return { status: 'unavailable' };
    }

    let probeUrl: string;
    try {
      probeUrl = resolveCdpProbeUrl(this.endpoint);
    } catch (error: unknown) {
      this.logger?.debug('Invalid CDP endpoint configured; reporting stopped', { error });
      return { status: 'stopped' };
    }

    try {
      const response = await this.probe(probeUrl, this.timeoutMs);
      if (response.statusCode !== 200) {
        this.logger?.debug('CDP probe returned non-200 status', {
          statusCode: response.statusCode,
        });
        return { status: 'stopped' };
      }

      const parsed: unknown = JSON.parse(response.body);
      if (
        isPlainRecord(parsed) &&
        (isNonEmptyString(parsed['webSocketDebuggerUrl']) || isNonEmptyString(parsed['Browser']))
      ) {
        return { status: 'running' };
      }

      this.logger?.debug('CDP probe JSON payload missing expected debugger metadata');
      return { status: 'stopped' };
    } catch (error: unknown) {
      this.logger?.debug('CDP probe failed; reporting stopped', { error });
      return { status: 'stopped' };
    }
  }
}
