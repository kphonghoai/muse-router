import { StationError } from '../errors/station-error.ts';
import { SecretRedactor, type StationLogger } from '../logger.ts';
import { type AccountRecord, DEFAULT_PROXY_ID } from '../pool/types.ts';
import {
  type Socks5HealthCheckResult,
  type Socks5ProxyTarget,
  checkSocks5Health,
  isSocks5ProxyUrl,
  parseSocks5ProxyUrl,
  scrubSocks5ErrorMessage,
} from './socks5-client.ts';

/** Default pre-job SOCKS5 health-check timeout in milliseconds (2 seconds). */
export const DEFAULT_EGRESS_HEALTH_TIMEOUT_MS = 2_000;

/**
 * Default slot-to-egress route map:
 * - LA slots (MUSE01, MUSE02, MUSE3, MUSE5, MUSE6, MUSE08): `direct` (via machine tunnel)
 * - MUSE04 (Vancouver): `socks5://127.0.0.1:19002`
 * - MUSE06 (Tokyo): `socks5://127.0.0.1:19003`
 * - MUSE07, MUSE09 (Singapore): `socks5://127.0.0.1:19004`
 */
export const DEFAULT_SLOT_EGRESS_MAP: Readonly<Record<string, string>> = {
  MUSE04: 'socks5://127.0.0.1:19002',
  MUSE06: 'socks5://127.0.0.1:19003',
  MUSE07: 'socks5://127.0.0.1:19004',
  MUSE09: 'socks5://127.0.0.1:19004',
};

/** Resolved egress routing mode for an account. */
export type ResolvedEgressMode = 'direct' | 'http_proxy' | 'socks5';

/** Resolved egress route descriptor returned by {@link EgressRouter.resolveRoute}. */
export interface ResolvedEgressRoute {
  readonly mode: ResolvedEgressMode;
  readonly proxyId: string;
  readonly slotKey: string | null;
  readonly socksTarget: Socks5ProxyTarget | null;
}

/** Injectable health-check callback for SOCKS5 egress routes. */
export type EgressSocksHealthChecker = (
  target: Socks5ProxyTarget,
  route: ResolvedEgressRoute,
) => Promise<Socks5HealthCheckResult>;

/** Configuration options accepted by {@link EgressRouter}. */
export interface EgressRouterOptions {
  readonly slotMap?: Readonly<Record<string, string>>;
  readonly accountMap?: Readonly<Record<string, string>>;
  readonly healthCheckTimeoutMs?: number;
  readonly healthChecker?: EgressSocksHealthChecker;
  readonly redactor?: SecretRedactor;
  readonly logger?: StationLogger;
}

/**
 * Extracts the leading canonical slot token (e.g. `MUSE04`, `MUSE6`, `MUSE06`) from an
 * account label such as `"MUSE04 - user@example.com"`, returning uppercase or `null`.
 */
export function extractSlotKey(label: string): string | null {
  const trimmed = label.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const match = /^([A-Za-z0-9_-]+)/.exec(trimmed);
  if (match === null || match[1] === undefined) {
    return null;
  }
  return match[1].toUpperCase();
}

function normalizeRouteMap(
  rawMap: Readonly<Record<string, string>> | undefined,
  uppercaseKeys: boolean,
): Map<string, string> {
  const result = new Map<string, string>();
  if (rawMap === undefined) {
    return result;
  }
  for (const [key, value] of Object.entries(rawMap)) {
    const cleanKey = uppercaseKeys ? key.trim().toUpperCase() : key.trim();
    const cleanVal = value.trim();
    if (cleanKey.length > 0 && cleanVal.length > 0) {
      result.set(cleanKey, cleanVal);
    }
  }
  return result;
}

/**
 * Resolves per-account upstream egress routes (`direct`, registered HTTP proxy, or SOCKS5
 * wireproxy route) and enforces fail-closed pre-job SOCKS5 health checks with zero fallback.
 */
export class EgressRouter {
  private readonly slotMap: Map<string, string>;
  private readonly accountMap: Map<string, string>;
  private readonly healthCheckTimeoutMs: number;
  private readonly healthChecker: EgressSocksHealthChecker;
  private readonly redactor: SecretRedactor;
  private readonly logger: StationLogger | undefined;

  constructor(options: EgressRouterOptions = {}) {
    this.slotMap = normalizeRouteMap(options.slotMap ?? DEFAULT_SLOT_EGRESS_MAP, true);
    this.accountMap = normalizeRouteMap(options.accountMap, false);
    const timeoutMs = options.healthCheckTimeoutMs ?? DEFAULT_EGRESS_HEALTH_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(`healthCheckTimeoutMs must be a positive integer, got ${timeoutMs}`);
    }
    this.healthCheckTimeoutMs = timeoutMs;
    this.redactor = options.redactor ?? options.logger?.redactor ?? new SecretRedactor();
    this.logger = options.logger;
    this.healthChecker =
      options.healthChecker ??
      ((target) => checkSocks5Health(target, this.healthCheckTimeoutMs, this.redactor));
  }

  /**
   * Resolves the effective egress route for `account`:
   * 1. Explicit non-`"direct"` `account.proxyId` (e.g. `socks5://127.0.0.1:19002` or `prx_...`)
   * 2. Explicit `accountMap[account.id]` override
   * 3. Canonical `slotMap[slotKey]` mapping (e.g. `MUSE04` -> `19002`)
   * 4. Fallback `"direct"` (LA machine-wide tunnel)
   */
  resolveRoute(account: Pick<AccountRecord, 'id' | 'label' | 'proxyId'>): ResolvedEgressRoute {
    const slotKey = extractSlotKey(account.label);
    const explicitProxyId = account.proxyId.trim();

    let effectiveProxy = explicitProxyId;
    if (effectiveProxy.length === 0 || effectiveProxy === DEFAULT_PROXY_ID) {
      const byAccount = this.accountMap.get(account.id);
      const bySlot = slotKey !== null ? this.slotMap.get(slotKey) : undefined;
      effectiveProxy = byAccount ?? bySlot ?? DEFAULT_PROXY_ID;
    }

    if (effectiveProxy === DEFAULT_PROXY_ID) {
      return {
        mode: 'direct',
        proxyId: DEFAULT_PROXY_ID,
        slotKey,
        socksTarget: null,
      };
    }

    if (isSocks5ProxyUrl(effectiveProxy)) {
      const target = parseSocks5ProxyUrl(effectiveProxy, this.redactor);
      return {
        mode: 'socks5',
        proxyId: target.url,
        slotKey,
        socksTarget: target,
      };
    }

    return {
      mode: 'http_proxy',
      proxyId: effectiveProxy,
      slotKey,
      socksTarget: null,
    };
  }

  /**
   * Resolves the account's egress route and runs a fail-closed pre-job health check when
   * routed via SOCKS5. Throws a `503` `StationError` on unhealthy SOCKS5 proxies without ever
   * falling back to `direct` or any alternate route.
   */
  async resolveAndCheckHealth(
    account: Pick<AccountRecord, 'id' | 'label' | 'proxyId'>,
  ): Promise<ResolvedEgressRoute> {
    const route = this.resolveRoute(account);
    if (route.mode !== 'socks5' || route.socksTarget === null) {
      return route;
    }

    const health = await this.healthChecker(route.socksTarget, route);
    if (!health.healthy) {
      const safeDetail = scrubSocks5ErrorMessage(
        health.error ?? 'SOCKS5 health check failed',
        route.socksTarget,
        this.redactor,
      );
      const slotDesc = route.slotKey ?? account.id;
      this.logger?.warn('Blocked upstream job due to unhealthy egress proxy (fail-closed)', {
        accountId: account.id,
        slotKey: route.slotKey,
        proxyId: route.proxyId,
        error: safeDetail,
      });
      throw new StationError(
        'internal_error',
        `Egress proxy ${route.proxyId} for slot ${slotDesc} is unhealthy (${safeDetail}); job blocked fail-closed without fallback`,
        {
          statusCode: 503,
          errorType: 'service_unavailable_error',
        },
      );
    }

    return route;
  }
}
