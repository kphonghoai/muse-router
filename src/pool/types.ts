import type { ImportErrorRow } from '../logger.ts';

/** Default proxy assignment indicating direct (unproxied) upstream routing. */
export const DEFAULT_PROXY_ID = 'direct';

/** Supported Muse account named cookie keys (emitted first in deterministic order). */
export const KNOWN_COOKIE_NAMES = [
  'hatch_sess',
  'hatch_vml',
  'hatch_gw',
  'hatch_native_auth_device',
] as const;

/** Union of supported named Muse cookie field names. */
export type KnownCookieName = (typeof KNOWN_COOKIE_NAMES)[number];

/**
 * Raw cookie credentials stored for an imported Muse account.
 * Includes the four named Hatch cookies plus any preserved jar cookies (e.g. `datr`, `wd`, `dpr`)
 * in stored order.
 */
export interface AccountCookies {
  readonly hatch_sess: string;
  readonly hatch_vml?: string;
  readonly hatch_gw?: string;
  readonly hatch_native_auth_device?: string;
  readonly [cookieName: string]: string | undefined;
}

/**
 * Boolean-only cookie presence flags exposed on masked account records.
 * Raw values and partial previews are never exposed outside admin pool export.
 */
export interface MaskedAccountCookies {
  readonly hasHatchSess: boolean;
  readonly hasHatchVml: boolean;
  readonly hasHatchGw: boolean;
  readonly hasHatchNativeAuthDevice: boolean;
}

/** Per-account request counters and LRU usage timestamp. */
export interface AccountStats {
  readonly requestCount: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly lastUsedAt: string | null;
}

/** Health classification produced by the keep-alive scheduler. */
export type KeepAliveStatus = 'unknown' | 'ok' | 'session_expired' | 'error';

/** Persisted keep-alive health state for an account. */
export interface AccountKeepAliveState {
  readonly lastPingAt: string | null;
  readonly lastStatus: KeepAliveStatus;
  readonly lastError?: string;
}

/** Full persisted account record stored in `storage/accounts.json`. */
export interface AccountRecord {
  readonly id: string;
  readonly label: string;
  readonly cookies: AccountCookies;
  readonly enabled: boolean;
  readonly disabledReason: string | null;
  readonly proxyId: string;
  readonly videoCapable?: boolean;
  readonly plan: string | null;
  readonly tokenCredit: number | null;
  readonly stats: AccountStats;
  readonly keepAlive: AccountKeepAliveState;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Safe account projection exposing cookie presence strictly as boolean flags. */
export interface MaskedAccountRecord {
  readonly id: string;
  readonly label: string;
  readonly cookies: MaskedAccountCookies;
  readonly enabled: boolean;
  readonly disabledReason: string | null;
  readonly proxyId: string;
  readonly videoCapable?: boolean;
  readonly plan: string | null;
  readonly tokenCredit: number | null;
  readonly stats: AccountStats;
  readonly keepAlive: AccountKeepAliveState;
  /**
   * Derived flag: true when keep-alive last classified this account as
   * session_expired, i.e. it needs a fresh login/cookie before it can serve
   * jobs again. This is a state marker only; no automatic relogin is
   * performed by the station.
   */
  readonly needsRelogin: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * Cumulative request totals across the entire station lifetime.
 * Incremented on every recorded call and never decremented when accounts are deleted.
 */
export interface PoolMeta {
  readonly totalRequests: number;
  readonly totalSuccesses: number;
  readonly totalFailures: number;
}

/** Persisted JSON schema for `storage/accounts.json`. */
export interface AccountsStoreDocument {
  readonly version: 1;
  readonly poolMeta: PoolMeta;
  readonly accounts: AccountRecord[];
}

/** Validated structured-field account import payload. */
export interface ParsedStructuredAccountInput {
  readonly cookies: AccountCookies;
  readonly label: string;
  readonly proxyId: string;
  readonly videoCapable?: boolean;
}

/** Single parsed entry extracted from a bulk cookie string payload. */
export interface ParsedBulkCookieEntry {
  readonly line: number;
  readonly cookies: AccountCookies;
}

/** Result returned by parsing a multi-line bulk cookie string. */
export interface BulkCookieParseResult {
  readonly entries: ParsedBulkCookieEntry[];
  readonly errors: ImportErrorRow[];
}

/** Summary returned by bulk cookie string and pool JSON import operations. */
export interface BulkImportSummary {
  readonly importedCount: number;
  readonly failedCount: number;
  readonly accounts: MaskedAccountRecord[];
  readonly errors: ImportErrorRow[];
}

/** Cookie merge patch payload for `PATCH /admin/api/accounts/:id`. */
export interface AccountCookiesPatch {
  readonly hatch_sess?: string | null;
  readonly hatch_vml?: string | null;
  readonly hatch_gw?: string | null;
  readonly hatch_native_auth_device?: string | null;
  readonly [cookieName: string]: string | null | undefined;
}

/** Mutable fields accepted by `PATCH /admin/api/accounts/:id`. */
export interface AccountUpdateInput {
  readonly label?: string;
  readonly proxyId?: string;
  readonly videoCapable?: boolean;
  readonly cookies?: AccountCookiesPatch;
}

/** Admin-only unmasked pool backup payload returned by `POST /admin/api/accounts/export`. */
export interface PoolExportPayload {
  readonly version: 1;
  readonly exportedAt: string;
  readonly poolMeta: PoolMeta;
  readonly accounts: AccountRecord[];
}

/** Aggregated pool summary counts exposed on `GET /admin/api/dashboard`. */
export interface PoolDashboardSummary {
  readonly total: number;
  readonly enabled: number;
  readonly disabled: number;
  readonly healthy: number;
  readonly expired: number;
  readonly totalRequests: number;
  readonly totalSuccesses: number;
  readonly totalFailures: number;
}
