import { isStationError } from '../errors/station-error.ts';
import type { StationLogger } from '../logger.ts';
import type { AccountCookies, AccountRecord } from '../pool/types.ts';
import type { ProxyTransport, TransportResponse } from '../proxy/proxy-transport.ts';
import {
  type MuseSsrCredentials,
  type MuseWireAdapter,
  extractSsrCredentials,
  mergeSetCookies,
} from './muse-wire-adapter.ts';

/** Default settle wait after HTTP page-load wake (3 seconds, matching observed VM resume time). */
export const DEFAULT_WAKE_SETTLE_DELAY_MS = 3_000;

/** Result returned by a {@link VmWakeProvider.wake} attempt. */
export interface VmWakeResult {
  readonly ok: boolean;
  readonly cookieExpired?: boolean;
  readonly rotatedCookies?: AccountCookies;
  readonly ssrCredentials?: MuseSsrCredentials | null;
  readonly message?: string;
}

/** Injectable sleep callback for deterministic wake settle testing. */
export type WakeSleepFn = (ms: number) => Promise<void>;

/**
 * Pluggable interface for waking a suspended upstream microVM before retrying session fetch
 * and Noise WSS connect.
 *
 * Production facts:
 * - Idle accounts' microVMs auto-suspend after ~3.5–6 minutes.
 * - Calling token mint or live session fetch returns the sleeping VM's id
 *   WITHOUT waking it, and connecting the Noise WSS URL to a sleeping VM fails with HTTP 502.
 * - Loading `muse.ai/` in a browser for ~3 seconds reliably wakes the microVM.
 *
 * Default implementation: {@link HttpPageLoadVmWakeProvider} faithfully replicates the browser's
 * document navigation (`GET /` with full Chrome `sec-fetch-mode: navigate` headers), merges any
 * rotated `Set-Cookie` headers, hits the initial bare session endpoint, and waits the settle window.
 *
 * Headless-browser fallback: if live production testing shows that the edge/frontend only wakes
 * suspended VMs via client-side JavaScript execution (beyond SSR `GET /` + session fetch),
 * callers can inject a headless Chromium/CDP implementation of {@link VmWakeProvider} (for example,
 * a `CdpVmWakeProvider` driving `Page.navigate` against the station's isolated Chrome CDP port)
 * without changing any caller, tester, or dispatcher logic.
 */
export interface VmWakeProvider {
  wake(
    account: AccountRecord,
    cookies: AccountCookies,
    timeoutMs: number,
  ): Promise<VmWakeResult>;
}

/** Construction options for {@link HttpPageLoadVmWakeProvider}. */
export interface HttpPageLoadVmWakeProviderOptions {
  readonly transport: ProxyTransport;
  readonly adapter: MuseWireAdapter;
  readonly settleDelayMs?: number;
  readonly sleep?: WakeSleepFn;
  readonly logger?: StationLogger;
}

function defaultWakeSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function isLoginRedirect(response: TransportResponse): boolean {
  if (response.statusCode !== 301 && response.statusCode !== 302 && response.statusCode !== 307 && response.statusCode !== 308) {
    return false;
  }
  const rawLocation = response.headers['location'];
  const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
  if (typeof location !== 'string') {
    return true;
  }
  return /\/(?:login|auth|signin)\b/i.test(location);
}

/**
 * Pure-HTTP replication of the browser page-load wake flow:
 * 1. `GET /` with exact Chrome document-navigation headers and the account's full cookie jar
 *    (routed through `account.proxyId`, fail-closed).
 * 2. Detects HTTP 401 or login redirect (`302`/`307` -> `/login` or `/auth`) as `cookieExpired`.
 * 3. Merges rotated `Set-Cookie` headers (ignoring `Max-Age=0` deletes) and extracts any SSR
 *    gateway credentials embedded in HTML/RSC flight chunks.
 * 4. Follows up with the browser's initial bare session fetch using updated
 *    cookies and merges any additional rotated `Set-Cookie` headers.
 * 5. Waits `settleDelayMs` (default 3000ms) for the suspended microVM to finish resuming.
 */
export class HttpPageLoadVmWakeProvider implements VmWakeProvider {
  private readonly transport: ProxyTransport;
  private readonly adapter: MuseWireAdapter;
  private readonly settleDelayMs: number;
  private readonly sleep: WakeSleepFn;
  private readonly logger: StationLogger | undefined;

  constructor(options: HttpPageLoadVmWakeProviderOptions) {
    this.transport = options.transport;
    this.adapter = options.adapter;
    this.settleDelayMs = options.settleDelayMs ?? DEFAULT_WAKE_SETTLE_DELAY_MS;
    this.sleep = options.sleep ?? defaultWakeSleep;
    this.logger = options.logger;
  }

  /** Executes the pure-HTTP page-load wake sequence for a suspended account microVM. */
  async wake(
    account: AccountRecord,
    cookies: AccountCookies,
    timeoutMs: number,
  ): Promise<VmWakeResult> {
    let activeCookies = cookies;
    let cookiesChanged = false;

    const pageReq = this.adapter.buildPageWakeRequest(activeCookies, account);
    let pageRes: TransportResponse;
    try {
      pageRes = await this.transport.request({
        proxyId: account.proxyId,
        url: pageReq.url,
        method: pageReq.method,
        headers: pageReq.headers,
        timeoutMs,
      });
    } catch (error: unknown) {
      if (isStationError(error)) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        message: `HTTP page-load wake failed: ${message}`,
      };
    }

    const mergedFromPage = mergeSetCookies(activeCookies, pageRes.headers['set-cookie']);
    if (mergedFromPage.changed) {
      activeCookies = mergedFromPage.cookies;
      cookiesChanged = true;
    }

    if (pageRes.statusCode === 401 || isLoginRedirect(pageRes)) {
      return {
        ok: false,
        cookieExpired: true,
        ...(cookiesChanged ? { rotatedCookies: activeCookies } : {}),
        message: `Page wake indicated expired session (HTTP ${pageRes.statusCode})`,
      };
    }

    const html = pageRes.body.toString('utf8');
    const ssrCredentials = extractSsrCredentials(html, this.adapter.noiseBaseUrl);

    // Follow up with the browser's bare session touch using any freshly rotated cookies.
    const bareSessionReq = this.adapter.buildSessionFetchRequest(activeCookies, false, account);
    try {
      const bareRes = await this.transport.request({
        proxyId: account.proxyId,
        url: bareSessionReq.url,
        method: bareSessionReq.method,
        headers: bareSessionReq.headers,
        timeoutMs,
      });
      const mergedFromBare = mergeSetCookies(activeCookies, bareRes.headers['set-cookie']);
      if (mergedFromBare.changed) {
        activeCookies = mergedFromBare.cookies;
        cookiesChanged = true;
      }
      if (bareRes.statusCode === 401) {
        return {
          ok: false,
          cookieExpired: true,
          ...(cookiesChanged ? { rotatedCookies: activeCookies } : {}),
          message: 'Bare session wake call returned HTTP 401 (session expired)',
        };
      }
    } catch (error: unknown) {
      if (isStationError(error)) {
        throw error;
      }
      this.logger?.debug('Bare session follow-up during HTTP wake failed (continuing to settle)', {
        accountId: account.id,
      });
    }

    if (this.settleDelayMs > 0) {
      await this.sleep(this.settleDelayMs);
    }

    return {
      ok: true,
      ...(cookiesChanged ? { rotatedCookies: activeCookies } : {}),
      ssrCredentials,
    };
  }
}
