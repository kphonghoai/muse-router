/** Supported proxy protocol types in Muse Station (HTTP only). */
export type ProxyType = 'HTTP';

/** Connectivity test outcome status recorded on a proxy record. */
export type ProxyTestStatus = 'ok' | 'failed' | 'untested';

/** Latest connectivity probe outcome persisted on a {@link ProxyRecord}. */
export interface ProxyTestResult {
  readonly status: ProxyTestStatus;
  readonly exitIp: string | null;
  readonly countryCode: string | null;
  readonly countryName: string | null;
  readonly latencyMs: number | null;
  readonly testedAt: string | null;
  readonly error: string | null;
}

/**
 * Full persisted proxy record stored in `storage/proxies.json`.
 * `password` is a secret and MUST NEVER be returned on any HTTP API surface.
 */
export interface ProxyRecord {
  readonly id: string;
  readonly displayName: string | null;
  readonly type: ProxyType;
  readonly host: string;
  readonly port: number;
  readonly username: string | null;
  readonly password: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastTest: ProxyTestResult | null;
}

/**
 * Masked proxy record returned by admin HTTP APIs.
 * Omits `password` completely and exposes only the `hasPassword` presence flag.
 */
export interface MaskedProxyRecord {
  readonly id: string;
  readonly displayName: string | null;
  readonly type: ProxyType;
  readonly host: string;
  readonly port: number;
  readonly username: string | null;
  readonly hasPassword: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastTest: ProxyTestResult | null;
  readonly assignedAccountCount?: number;
}

/** Top-level JSON envelope persisted in `storage/proxies.json`. */
export interface ProxiesStoreDocument {
  readonly version: 1;
  readonly proxies: ProxyRecord[];
}

/** Validated and normalized payload used to create a new HTTP proxy record. */
export interface CreateProxyInput {
  readonly host: string;
  readonly port: number;
  readonly type: ProxyType;
  readonly username: string | null;
  readonly password: string | null;
  readonly displayName: string | null;
}

/** Per-line validation error row returned by bulk proxy import (always secret-free). */
export interface BulkProxyImportError {
  readonly line: number;
  readonly reason: string;
}

/** Masked summary returned by `POST /admin/api/proxies/bulk`. */
export interface BulkProxyImportSummary {
  readonly importedCount: number;
  readonly skippedCount: number;
  readonly invalidCount: number;
  readonly proxies: MaskedProxyRecord[];
  readonly errors: BulkProxyImportError[];
}
