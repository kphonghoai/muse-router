import { performance } from 'node:perf_hooks';

import { DEFAULT_PROBE_URL, DEFAULT_PROXY_TEST_TIMEOUT_MS } from '../config.ts';
import { SecretRedactor, type StationLogger } from '../logger.ts';
import type { AccountPool } from '../pool/account-pool.ts';
import { DEFAULT_PROXY_ID } from '../pool/types.ts';
import type { EgressRouter } from './egress-router.ts';
import { parseProbeResponse } from './proxy-tester.ts';
import type { ProxyTransport } from './proxy-transport.ts';
import type { WireproxyInstanceStatus, WireproxyManager } from './wireproxy-manager.ts';

/** Canonical egress route identifiers displayed on the dashboard route matrix. */
export type EgressRouteId = 'direct' | 'vancouver' | 'tokyo' | 'singapore';

/** Secret-free runtime + GeoIP snapshot for a single egress route (`LA Direct` + wireproxy). */
export interface EgressRouteSnapshot {
  readonly id: EgressRouteId;
  readonly name: string;
  readonly region: string;
  readonly mode: 'direct' | 'socks5';
  readonly proxyUrl: string;
  readonly state: string;
  readonly healthy: boolean;
  readonly needed: boolean;
  readonly exitIp: string | null;
  readonly countryCode: string | null;
  readonly countryName: string | null;
  readonly pingMs: number | null;
  readonly pid: number | null;
  readonly restartCount: number;
  readonly accountCount: number;
  readonly lastCheckAt: string | null;
  readonly lastError: string | null;
}

/** Probe outcome returned by an injectable egress GeoIP probe callback. */
export interface EgressProbeOutcome {
  readonly healthy: boolean;
  readonly exitIp: string | null;
  readonly countryCode: string | null;
  readonly countryName: string | null;
  readonly pingMs: number | null;
  readonly checkedAt: string;
  readonly error: string | null;
}

/** Injectable GeoIP probe callback for deterministic offline testing. */
export type EgressRouteProbeFn = (proxyUrl: string) => Promise<EgressProbeOutcome>;

/** Construction options accepted by {@link EgressStatusService}. */
export interface EgressStatusServiceOptions {
  readonly wireproxyManager: WireproxyManager;
  readonly accountPool: AccountPool;
  readonly egressRouter: EgressRouter;
  readonly proxyTransport: ProxyTransport;
  readonly probeUrl?: string;
  readonly probeTimeoutMs?: number;
  readonly probeRouteFn?: EgressRouteProbeFn;
  readonly logger?: StationLogger;
  readonly redactor?: SecretRedactor;
  readonly clock?: () => Date;
}

interface CachedProbeMeta {
  readonly healthy: boolean;
  readonly exitIp: string | null;
  readonly countryCode: string | null;
  readonly countryName: string | null;
  readonly pingMs: number | null;
  readonly checkedAt: string;
  readonly error: string | null;
}

const REGION_BY_INSTANCE_NAME: Readonly<Record<string, { readonly label: string; readonly region: string }>> = {
  vancouver: { label: 'Vancouver', region: 'Vancouver, Canada' },
  tokyo: { label: 'Tokyo', region: 'Tokyo, Japan' },
  singapore: { label: 'Singapore', region: 'Singapore, SG' },
};

function toRouteId(name: string): EgressRouteId {
  if (name === 'vancouver' || name === 'tokyo' || name === 'singapore') {
    return name;
  }
  return 'direct';
}

/**
 * Aggregates live status for `LA Direct` and the 3 managed wireproxy SOCKS5 routes
 * (`Vancouver`, `Tokyo`, `Singapore`), with on-demand GeoIP/ping probing cached in memory.
 */
export class EgressStatusService {
  private readonly wireproxyManager: WireproxyManager;
  private readonly accountPool: AccountPool;
  private readonly egressRouter: EgressRouter;
  private readonly proxyTransport: ProxyTransport;
  private readonly probeUrl: string;
  private readonly probeTimeoutMs: number;
  private readonly probeRouteFn: EgressRouteProbeFn;
  private readonly logger: StationLogger | undefined;
  private readonly redactor: SecretRedactor;
  private readonly clock: () => Date;
  private readonly cachedProbes = new Map<string, CachedProbeMeta>();

  constructor(options: EgressStatusServiceOptions) {
    this.wireproxyManager = options.wireproxyManager;
    this.accountPool = options.accountPool;
    this.egressRouter = options.egressRouter;
    this.proxyTransport = options.proxyTransport;
    this.probeUrl = options.probeUrl ?? DEFAULT_PROBE_URL;
    this.probeTimeoutMs = Math.min(options.probeTimeoutMs ?? DEFAULT_PROXY_TEST_TIMEOUT_MS, 5_000);
    this.logger = options.logger;
    this.redactor = options.redactor ?? options.logger?.redactor ?? new SecretRedactor();
    this.clock = options.clock ?? (() => new Date());
    this.probeRouteFn = options.probeRouteFn ?? ((proxyUrl) => this.defaultProbeRoute(proxyUrl));
  }

  /**
   * Returns current status snapshots for `LA Direct` plus all managed wireproxy instances,
   * optionally running a fresh health-check + GeoIP/ping probe when `probe` is `true`.
   */
  async listRoutes(options: { readonly probe?: boolean } = {}): Promise<EgressRouteSnapshot[]> {
    if (options.probe === true) {
      await this.wireproxyManager.runHealthCheckCycle();
    }

    const [instances, accounts] = await Promise.all([
      Promise.resolve(this.wireproxyManager.getStatuses()),
      this.accountPool.listAccounts(),
    ]);

    const accountCounts = new Map<string, number>();
    for (const account of accounts) {
      const resolved = this.egressRouter.resolveRoute(account);
      const key = resolved.mode === 'direct' ? DEFAULT_PROXY_ID : resolved.proxyId;
      accountCounts.set(key, (accountCounts.get(key) ?? 0) + 1);
    }

    if (options.probe === true) {
      const targets: string[] = [DEFAULT_PROXY_ID];
      for (const instance of instances) {
        if (instance.needed || instance.healthy) {
          targets.push(instance.proxyUrl);
        }
      }
      await Promise.all(
        targets.map(async (proxyUrl) => {
          const result = await this.probeRouteFn(proxyUrl);
          this.cachedProbes.set(proxyUrl, result);
        }),
      );
    }

    const directCount = accountCounts.get(DEFAULT_PROXY_ID) ?? 0;
    const directProbe = this.cachedProbes.get(DEFAULT_PROXY_ID);
    const directRoute: EgressRouteSnapshot = {
      id: 'direct',
      name: 'LA Direct',
      region: 'Los Angeles (Host Tunnel)',
      mode: 'direct',
      proxyUrl: DEFAULT_PROXY_ID,
      state: directProbe !== undefined ? (directProbe.healthy ? 'running' : 'unhealthy') : 'direct',
      healthy: directProbe !== undefined ? directProbe.healthy : true,
      needed: directCount > 0,
      exitIp: directProbe?.exitIp ?? null,
      countryCode: directProbe?.countryCode ?? null,
      countryName: directProbe?.countryName ?? null,
      pingMs: directProbe?.pingMs ?? null,
      pid: null,
      restartCount: 0,
      accountCount: directCount,
      lastCheckAt: directProbe?.checkedAt ?? null,
      lastError: directProbe?.error ?? null,
    };

    const wireproxyRoutes = instances.map((instance) =>
      this.mapWireproxyInstance(instance, accountCounts.get(instance.proxyUrl) ?? 0),
    );

    return [directRoute, ...wireproxyRoutes];
  }

  private mapWireproxyInstance(
    instance: WireproxyInstanceStatus,
    accountCount: number,
  ): EgressRouteSnapshot {
    const cached = this.cachedProbes.get(instance.proxyUrl);
    const meta = REGION_BY_INSTANCE_NAME[instance.name];
    const pingMs = cached?.pingMs ?? instance.latencyMs;
    const lastError =
      instance.lastError ??
      (instance.healthy ? (cached?.error ?? null) : null);

    return {
      id: toRouteId(instance.name),
      name: meta?.label ?? instance.name,
      region: meta?.region ?? instance.name,
      mode: 'socks5',
      proxyUrl: instance.proxyUrl,
      state: instance.state,
      healthy: instance.healthy,
      needed: instance.needed,
      exitIp: cached?.exitIp ?? null,
      countryCode: cached?.countryCode ?? null,
      countryName: cached?.countryName ?? null,
      pingMs,
      pid: instance.pid,
      restartCount: instance.restartCount,
      accountCount,
      lastCheckAt: cached?.checkedAt ?? instance.lastCheckAt,
      lastError,
    };
  }

  private async defaultProbeRoute(proxyUrl: string): Promise<EgressProbeOutcome> {
    const checkedAt = this.clock().toISOString();
    const startMs = performance.now();
    try {
      const response = await this.proxyTransport.request({
        proxyId: proxyUrl,
        url: this.probeUrl,
        method: 'GET',
        timeoutMs: this.probeTimeoutMs,
      });
      const pingMs = Math.max(1, Math.round(performance.now() - startMs));
      if (response.statusCode < 200 || response.statusCode >= 300) {
        return {
          healthy: false,
          exitIp: null,
          countryCode: null,
          countryName: null,
          pingMs,
          checkedAt,
          error: `GeoIP probe HTTP ${response.statusCode}`,
        };
      }
      const parsed = parseProbeResponse(response.body.toString('utf8'));
      return {
        healthy: true,
        exitIp: parsed.ip,
        countryCode: parsed.countryCode,
        countryName: parsed.countryName,
        pingMs,
        checkedAt,
        error: null,
      };
    } catch (error: unknown) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeError = this.redactor.redactString(rawMessage).slice(0, 200);
      this.logger?.debug('Egress GeoIP probe failed', { proxyUrl, error: safeError });
      return {
        healthy: false,
        exitIp: null,
        countryCode: null,
        countryName: null,
        pingMs: null,
        checkedAt,
        error: safeError,
      };
    }
  }
}
