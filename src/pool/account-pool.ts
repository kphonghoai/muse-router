import crypto from 'node:crypto';

import type { ImportErrorRow, SecretRedactor } from '../logger.ts';
import type { PoolHealthCounts } from '../server/station-server.ts';
import { JsonStore } from '../storage/json-store.ts';
import {
  CookieValidationError,
  assertNoControlCharacters,
  extractCookieSecretValues,
  isLegacyDisallowedCookieName,
  maskAccount,
  parseAccountCookiesRecord,
  parseBulkCookieStrings,
  parseStructuredCookieFields,
  sanitizeStoredCookies,
} from './cookie-parser.ts';
import {
  type AccountCookies,
  type AccountKeepAliveState,
  type AccountRecord,
  type AccountStats,
  type AccountsStoreDocument,
  type BulkImportSummary,
  DEFAULT_PROXY_ID,
  KNOWN_COOKIE_NAMES,
  type KeepAliveStatus,
  type MaskedAccountRecord,
  type PoolDashboardSummary,
  type PoolExportPayload,
  type PoolMeta,
} from './types.ts';

const ACCOUNT_ID_BYTES = 8;
const NAMED_COOKIE_NAME_SET = new Set<string>(KNOWN_COOKIE_NAMES);
const DANGEROUS_PROPERTY_NAMES = new Set<string>(['__proto__', 'constructor', 'prototype']);

function isKeepAliveStatus(value: unknown): value is KeepAliveStatus {
  return value === 'unknown' || value === 'ok' || value === 'session_expired' || value === 'error';
}

/** Injectable clock returning the current timestamp for deterministic testing. */
export type Clock = () => Date;

/** Options accepted by {@link AccountPool}. */
export interface AccountPoolOptions {
  readonly filePath: string;
  readonly clock?: Clock;
  readonly redactor?: SecretRedactor;
}

/** Optional defaults applied when importing accounts via cookie string. */
export interface CookieStringImportOptions {
  readonly label?: string;
  readonly proxyId?: string;
  readonly videoCapable?: boolean;
}

/** Filter options controlling account selection in {@link AccountPool.pickAccount}. */
export interface PickAccountOptions {
  readonly requireVideoCapable?: boolean;
  /** Pin selection to exactly this account id (still subject to enabled/session/video eligibility). */
  readonly pinAccountId?: string;
}

/** Patch payload updating only `keepAlive` fields on an existing account record. */
export interface KeepAlivePatch {
  readonly lastPingAt: string;
  readonly lastStatus: KeepAliveStatus;
  readonly lastError?: string;
}

function createEmptyAccountsDocument(): AccountsStoreDocument {
  return {
    version: 1,
    poolMeta: {
      totalRequests: 0,
      totalSuccesses: 0,
      totalFailures: 0,
    },
    accounts: [],
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function generateUniqueAccountId(existingIds: ReadonlySet<string>): string {
  let candidate = `acc_${crypto.randomBytes(ACCOUNT_ID_BYTES).toString('hex')}`;
  while (existingIds.has(candidate)) {
    candidate = `acc_${crypto.randomBytes(ACCOUNT_ID_BYTES).toString('hex')}`;
  }
  return candidate;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function normalizeImportedStats(raw: unknown): AccountStats {
  if (!isPlainRecord(raw)) {
    return {
      requestCount: 0,
      successCount: 0,
      failureCount: 0,
      lastUsedAt: null,
    };
  }
  return {
    requestCount: isNonNegativeInteger(raw['requestCount']) ? raw['requestCount'] : 0,
    successCount: isNonNegativeInteger(raw['successCount']) ? raw['successCount'] : 0,
    failureCount: isNonNegativeInteger(raw['failureCount']) ? raw['failureCount'] : 0,
    lastUsedAt: typeof raw['lastUsedAt'] === 'string' ? raw['lastUsedAt'] : null,
  };
}

function normalizeImportedKeepAlive(raw: unknown, redactor?: SecretRedactor): AccountKeepAliveState {
  if (!isPlainRecord(raw)) {
    return {
      lastPingAt: null,
      lastStatus: 'unknown',
    };
  }

  const rawStatus = raw['lastStatus'];
  const lastStatus: KeepAliveStatus = isKeepAliveStatus(rawStatus) ? rawStatus : 'unknown';

  const lastPingAt = typeof raw['lastPingAt'] === 'string' ? raw['lastPingAt'] : null;
  const rawLastError = raw['lastError'];
  if (typeof rawLastError === 'string' && rawLastError.trim().length > 0) {
    const safeError =
      redactor !== undefined ? redactor.redactString(rawLastError) : rawLastError;
    return {
      lastPingAt,
      lastStatus,
      lastError: safeError,
    };
  }

  return {
    lastPingAt,
    lastStatus,
  };
}

function normalizeOptionalString(
  raw: unknown,
  fieldName: string,
  defaultValue: string,
): string {
  if (raw === undefined || raw === null) {
    return defaultValue;
  }
  if (typeof raw !== 'string') {
    throw new CookieValidationError(`Field "${fieldName}" must be a string`, {
      param: fieldName,
    });
  }
  assertNoControlCharacters(raw, fieldName);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : defaultValue;
}

function sanitizeAccountsDocument(doc: AccountsStoreDocument): {
  readonly doc: AccountsStoreDocument;
  readonly changed: boolean;
} {
  let changed = false;
  const nextAccounts: AccountRecord[] = [];

  for (const account of doc.accounts) {
    const { cookies, changed: accountChanged } = sanitizeStoredCookies(account.cookies);
    if (accountChanged) {
      changed = true;
      nextAccounts.push({
        ...account,
        cookies,
      });
    } else {
      nextAccounts.push(account);
    }
  }

  if (!changed) {
    return { doc, changed: false };
  }

  return {
    doc: {
      ...doc,
      accounts: nextAccounts,
    },
    changed: true,
  };
}

function mergeCookiesPatch(
  existing: AccountCookies,
  rawPatch: unknown,
): AccountCookies {
  if (!isPlainRecord(rawPatch)) {
    throw new CookieValidationError('Field "cookies" must be a JSON object', {
      param: 'cookies',
    });
  }

  let hatchSess = existing.hatch_sess;
  if (Object.prototype.hasOwnProperty.call(rawPatch, 'hatch_sess')) {
    const rawSess = rawPatch['hatch_sess'];
    if (rawSess === null || typeof rawSess !== 'string') {
      throw new CookieValidationError('Field "hatch_sess" cannot be cleared or empty', {
        param: 'hatch_sess',
      });
    }
    assertNoControlCharacters(rawSess, 'hatch_sess');
    const trimmed = rawSess.trim();
    if (trimmed.length === 0) {
      throw new CookieValidationError('Field "hatch_sess" cannot be cleared or empty', {
        param: 'hatch_sess',
      });
    }
    hatchSess = trimmed;
  }

  const mergeOptional = (
    key: 'hatch_vml' | 'hatch_gw' | 'hatch_native_auth_device',
    currentValue: string | undefined,
  ): string | undefined => {
    if (!Object.prototype.hasOwnProperty.call(rawPatch, key)) {
      return currentValue;
    }
    const rawValue = rawPatch[key];
    if (rawValue === null) {
      return undefined;
    }
    if (typeof rawValue !== 'string') {
      throw new CookieValidationError(`Field "${key}" must be a string or null`, {
        param: key,
      });
    }
    assertNoControlCharacters(rawValue, key);
    const trimmed = rawValue.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };

  const hatchVml = mergeOptional('hatch_vml', existing.hatch_vml);
  const hatchGw = mergeOptional('hatch_gw', existing.hatch_gw);
  const hatchNativeAuthDevice = mergeOptional(
    'hatch_native_auth_device',
    existing.hatch_native_auth_device,
  );

  const extra = new Map<string, string>();
  for (const [key, value] of Object.entries(existing)) {
    if (
      NAMED_COOKIE_NAME_SET.has(key) ||
      DANGEROUS_PROPERTY_NAMES.has(key) ||
      isLegacyDisallowedCookieName(key)
    ) {
      continue;
    }
    if (typeof value === 'string' && value.length > 0) {
      extra.set(key, value);
    }
  }

  for (const [rawKey, rawValue] of Object.entries(rawPatch)) {
    if (NAMED_COOKIE_NAME_SET.has(rawKey) || DANGEROUS_PROPERTY_NAMES.has(rawKey)) {
      continue;
    }
    if (isLegacyDisallowedCookieName(rawKey)) {
      if (typeof rawValue === 'string') {
        assertNoControlCharacters(rawValue, rawKey);
      }
      continue;
    }
    if (rawValue === null) {
      extra.delete(rawKey);
      continue;
    }
    if (typeof rawValue !== 'string') {
      throw new CookieValidationError(`Field "${rawKey}" must be a string or null`, {
        param: rawKey,
      });
    }
    assertNoControlCharacters(rawKey, 'cookies');
    assertNoControlCharacters(rawValue, rawKey);
    const key = rawKey.trim();
    const trimmed = rawValue.trim();
    if (
      key.length === 0 ||
      NAMED_COOKIE_NAME_SET.has(key) ||
      DANGEROUS_PROPERTY_NAMES.has(key) ||
      isLegacyDisallowedCookieName(key)
    ) {
      continue;
    }
    if (trimmed.length === 0) {
      extra.delete(key);
    } else {
      extra.set(key, trimmed);
    }
  }

  const merged: { hatch_sess: string; [cookieName: string]: string | undefined } = {
    hatch_sess: hatchSess,
    ...(hatchVml !== undefined ? { hatch_vml: hatchVml } : {}),
    ...(hatchGw !== undefined ? { hatch_gw: hatchGw } : {}),
    ...(hatchNativeAuthDevice !== undefined
      ? { hatch_native_auth_device: hatchNativeAuthDevice }
      : {}),
  };
  for (const [key, value] of extra) {
    merged[key] = value;
  }

  return merged;
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function compareIsoTimestamps(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  return compareStrings(left, right);
}

/** Returns `true` when an account is capable of video generation (defaults to `true` when omitted). */
export function isAccountVideoCapable(account: Pick<AccountRecord, 'videoCapable'>): boolean {
  return account.videoCapable !== false;
}

function isAccountEligibleForLru(
  account: AccountRecord,
  options?: PickAccountOptions,
): boolean {
  if (options?.pinAccountId !== undefined && account.id !== options.pinAccountId) {
    return false;
  }
  if (!account.enabled || account.keepAlive.lastStatus === 'session_expired') {
    return false;
  }
  if (options?.requireVideoCapable === true && !isAccountVideoCapable(account)) {
    return false;
  }
  return true;
}

function compareLruPriority(left: AccountRecord, right: AccountRecord): number {
  const leftUsed = left.stats.lastUsedAt;
  const rightUsed = right.stats.lastUsedAt;
  if (leftUsed === null && rightUsed !== null) {
    return -1;
  }
  if (leftUsed !== null && rightUsed === null) {
    return 1;
  }
  if (leftUsed !== null && rightUsed !== null) {
    const usedDiff = compareIsoTimestamps(leftUsed, rightUsed);
    if (usedDiff !== 0) {
      return usedDiff;
    }
  }

  const createdDiff = compareIsoTimestamps(left.createdAt, right.createdAt);
  if (createdDiff !== 0) {
    return createdDiff;
  }

  return compareStrings(left.id, right.id);
}

/**
 * Persistent Account Pool service backed by an atomic {@link JsonStore} (`storage/accounts.json`).
 * Manages account import (structured fields, single/bulk cookie strings, pool JSON),
 * masked CRUD reads, PATCH cookie merge semantics, enable/disable toggles, permanent deletion
 * (without decrementing cumulative `poolMeta` totals), and admin-only full pool export.
 */
export class AccountPool {
  private readonly store: JsonStore<AccountsStoreDocument>;
  private readonly clock: () => Date;
  private readonly redactor: SecretRedactor | undefined;
  private readonly registeredCookieSecrets = new Set<string>();
  private cachedDoc: AccountsStoreDocument = createEmptyAccountsDocument();
  private initialized = false;

  constructor(options: AccountPoolOptions) {
    this.store = new JsonStore<AccountsStoreDocument>({
      filePath: options.filePath,
      defaultValue: createEmptyAccountsDocument,
    });
    this.clock = options.clock ?? (() => new Date());
    this.redactor = options.redactor;
  }

  /** Loads persisted accounts from disk into the synchronized in-memory cache, migrating legacy keys on load. */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await this.mutateStore((doc) => {
      this.syncCache(doc);
      return {
        nextState: doc,
        result: undefined,
        write: false,
      };
    });
  }

  /**
   * Imports a single account via Form A structured cookie fields.
   * Rejects missing/blank `hatch_sess`, control characters, or duplicate `hatch_sess` with HTTP `422`.
   */
  async importFromFields(input: unknown): Promise<MaskedAccountRecord> {
    const parsed = parseStructuredCookieFields(input);

    return this.mutateStore((doc) => {
      const hasDuplicate = doc.accounts.some(
        (existing) => existing.cookies.hatch_sess === parsed.cookies.hatch_sess,
      );
      if (hasDuplicate) {
        this.syncCache(doc);
        throw new CookieValidationError('duplicate hatch_sess', { param: 'hatch_sess' });
      }

      const existingIds = new Set(doc.accounts.map((entry) => entry.id));
      const now = this.clock().toISOString();
      const record: AccountRecord = {
        id: generateUniqueAccountId(existingIds),
        label: parsed.label,
        cookies: parsed.cookies,
        enabled: true,
        disabledReason: null,
        proxyId: parsed.proxyId,
        videoCapable: parsed.videoCapable,
        plan: null,
        tokenCredit: null,
        stats: {
          requestCount: 0,
          successCount: 0,
          failureCount: 0,
          lastUsedAt: null,
        },
        keepAlive: {
          lastPingAt: null,
          lastStatus: 'unknown',
        },
        createdAt: now,
        updatedAt: now,
      };

      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: { ...doc.poolMeta },
        accounts: [...doc.accounts, record],
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: maskAccount(record),
      };
    });
  }

  /**
   * Imports one or many accounts from a full cookie string or multi-line bulk paste (Form B).
   * Atomically persists all valid non-duplicate entries and returns a masked summary with scrubbed errors.
   */
  async importFromCookieString(
    rawInput: string,
    options: CookieStringImportOptions = {},
  ): Promise<BulkImportSummary> {
    const label = normalizeOptionalString(options.label, 'label', '');
    const proxyId = normalizeOptionalString(options.proxyId, 'proxyId', DEFAULT_PROXY_ID);
    const videoCapable = options.videoCapable ?? true;
    if (typeof videoCapable !== 'boolean') {
      throw new CookieValidationError('Field "videoCapable" must be a boolean', {
        param: 'videoCapable',
      });
    }

    return this.mutateStore((doc) => {
      const existingHatchSess = new Set(doc.accounts.map((entry) => entry.cookies.hatch_sess));
      const parsed = parseBulkCookieStrings(rawInput, {
        existingHatchSess,
        redactor: this.redactor,
      });

      if (parsed.entries.length === 0) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: {
            importedCount: 0,
            failedCount: parsed.errors.length,
            accounts: [],
            errors: parsed.errors,
          },
          write: false,
        };
      }

      const existingIds = new Set(doc.accounts.map((entry) => entry.id));
      const now = this.clock().toISOString();
      const createdRecords: AccountRecord[] = [];

      for (const entry of parsed.entries) {
        const id = generateUniqueAccountId(existingIds);
        existingIds.add(id);
        createdRecords.push({
          id,
          label,
          cookies: entry.cookies,
          enabled: true,
          disabledReason: null,
          proxyId,
          videoCapable,
          plan: null,
          tokenCredit: null,
          stats: {
            requestCount: 0,
            successCount: 0,
            failureCount: 0,
            lastUsedAt: null,
          },
          keepAlive: {
            lastPingAt: null,
            lastStatus: 'unknown',
          },
          createdAt: now,
          updatedAt: now,
        });
      }

      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: { ...doc.poolMeta },
        accounts: [...doc.accounts, ...createdRecords],
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: {
          importedCount: createdRecords.length,
          failedCount: parsed.errors.length,
          accounts: createdRecords.map(maskAccount),
          errors: parsed.errors,
        },
      };
    });
  }

  /** Lists all accounts with cookie values masked strictly as boolean presence flags. */
  async listAccounts(): Promise<MaskedAccountRecord[]> {
    await this.initialize();
    return this.cachedDoc.accounts.map(maskAccount);
  }

  /** Returns a single masked account by ID, or `null` if no account exists with that ID. */
  async getAccount(id: string): Promise<MaskedAccountRecord | null> {
    await this.initialize();
    const match = this.cachedDoc.accounts.find((entry) => entry.id === id);
    return match === undefined ? null : maskAccount(match);
  }

  /**
   * Returns a cloned internal account record including raw cookies for trusted station internals.
   * Never expose this object directly on standard admin read endpoints.
   */
  async getAccountInternal(id: string): Promise<AccountRecord | null> {
    await this.initialize();
    const match = this.cachedDoc.accounts.find((entry) => entry.id === id);
    return match === undefined ? null : structuredClone(match);
  }

  /**
   * Returns cloned internal records for all currently enabled accounts.
   * Used by trusted background internals such as {@link KeepAliveScheduler}.
   */
  async listEnabledAccountsInternal(): Promise<AccountRecord[]> {
    await this.initialize();
    const enabled = this.cachedDoc.accounts.filter((entry) => entry.enabled);
    return structuredClone(enabled);
  }

  /**
   * Atomically patches ONLY the `keepAlive` fields on an existing account by `id` through
   * the store's serialized write queue. Preserves all concurrent edits to other fields,
   * redacts `lastError` before persistence, never auto-disables `enabled`, and acts as a
   * safe no-op (`null`) if the account was deleted mid-ping.
   */
  async patchKeepAlive(id: string, patch: KeepAlivePatch): Promise<MaskedAccountRecord | null> {
    return this.mutateStore((doc) => {
      const index = doc.accounts.findIndex((entry) => entry.id === id);
      const existing = index === -1 ? undefined : doc.accounts[index];
      if (existing === undefined) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      let sanitizedError: string | undefined;
      if (patch.lastStatus !== 'ok' && patch.lastError !== undefined) {
        const scrubbed =
          this.redactor !== undefined
            ? this.redactor.redactErrorForPersistence(patch.lastError)
            : patch.lastError;
        const trimmed = scrubbed.trim();
        if (trimmed.length > 0) {
          sanitizedError = trimmed;
        }
      }

      const nextKeepAlive: AccountKeepAliveState = {
        lastPingAt: patch.lastPingAt,
        lastStatus: patch.lastStatus,
        ...(sanitizedError !== undefined ? { lastError: sanitizedError } : {}),
      };

      const updated: AccountRecord = {
        ...existing,
        keepAlive: nextKeepAlive,
        updatedAt: this.clock().toISOString(),
      };

      const nextAccounts = doc.accounts.slice();
      nextAccounts[index] = updated;
      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: { ...doc.poolMeta },
        accounts: nextAccounts,
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: maskAccount(updated),
      };
    });
  }

  /**
   * Atomically persists rotated upstream cookies back into the account's full jar through the
   * serialized write queue, re-registering rotated secrets with {@link SecretRedactor}.
   * Acts as a safe no-op (`null`) if the account no longer exists or `hatch_sess` collides.
   */
  async persistRotatedCookies(
    id: string,
    rotatedCookies: AccountCookies,
  ): Promise<MaskedAccountRecord | null> {
    const validated = parseAccountCookiesRecord(rotatedCookies);

    return this.mutateStore((doc) => {
      const index = doc.accounts.findIndex((entry) => entry.id === id);
      const existing = index === -1 ? undefined : doc.accounts[index];
      if (existing === undefined) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const duplicate = doc.accounts.some(
        (other) => other.id !== id && other.cookies.hatch_sess === validated.hatch_sess,
      );
      if (duplicate) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: maskAccount(existing),
          write: false,
        };
      }

      const existingKeys = Object.keys(existing.cookies);
      const nextKeys = Object.keys(validated);
      const unchanged =
        existingKeys.length === nextKeys.length &&
        nextKeys.every((key) => existing.cookies[key] === validated[key]);
      if (unchanged) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: maskAccount(existing),
          write: false,
        };
      }

      const updated: AccountRecord = {
        ...existing,
        cookies: validated,
        updatedAt: this.clock().toISOString(),
      };

      const nextAccounts = doc.accounts.slice();
      nextAccounts[index] = updated;
      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: { ...doc.poolMeta },
        accounts: nextAccounts,
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: maskAccount(updated),
      };
    });
  }

  /**
   * Updates mutable fields (`label`, `proxyId`, and merged `cookies`) on an existing account.
   * Cookie updates use merge semantics: omitted keys stay unchanged, explicit `null` clears optional cookies,
   * and `hatch_sess` can never be cleared to empty. Returns `null` when the ID is not found.
   */
  async updateAccount(id: string, rawPatch: unknown): Promise<MaskedAccountRecord | null> {
    if (!isPlainRecord(rawPatch)) {
      throw new CookieValidationError('Update payload must be a JSON object');
    }

    return this.mutateStore((doc) => {
      const index = doc.accounts.findIndex((entry) => entry.id === id);
      if (index === -1) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const existing = doc.accounts[index];
      if (existing === undefined) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      let nextLabel = existing.label;
      if (Object.prototype.hasOwnProperty.call(rawPatch, 'label')) {
        const rawLabel = rawPatch['label'];
        if (typeof rawLabel !== 'string') {
          throw new CookieValidationError('Field "label" must be a string', { param: 'label' });
        }
        assertNoControlCharacters(rawLabel, 'label');
        nextLabel = rawLabel.trim();
      }

      let nextProxyId = existing.proxyId;
      if (Object.prototype.hasOwnProperty.call(rawPatch, 'proxyId')) {
        nextProxyId = normalizeOptionalString(rawPatch['proxyId'], 'proxyId', DEFAULT_PROXY_ID);
      }

      let nextVideoCapable = existing.videoCapable;
      if (Object.prototype.hasOwnProperty.call(rawPatch, 'videoCapable')) {
        const rawVideoCapable = rawPatch['videoCapable'];
        if (typeof rawVideoCapable !== 'boolean') {
          throw new CookieValidationError('Field "videoCapable" must be a boolean', {
            param: 'videoCapable',
          });
        }
        nextVideoCapable = rawVideoCapable;
      }

      let nextCookies = existing.cookies;
      if (Object.prototype.hasOwnProperty.call(rawPatch, 'cookies')) {
        nextCookies = mergeCookiesPatch(existing.cookies, rawPatch['cookies']);
        const duplicate = doc.accounts.some(
          (other) => other.id !== id && other.cookies.hatch_sess === nextCookies.hatch_sess,
        );
        if (duplicate) {
          throw new CookieValidationError('duplicate hatch_sess', { param: 'hatch_sess' });
        }
      }

      const updated: AccountRecord = {
        ...existing,
        label: nextLabel,
        proxyId: nextProxyId,
        ...(nextVideoCapable !== undefined ? { videoCapable: nextVideoCapable } : {}),
        cookies: nextCookies,
        updatedAt: this.clock().toISOString(),
      };

      const nextAccounts = doc.accounts.slice();
      nextAccounts[index] = updated;
      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: { ...doc.poolMeta },
        accounts: nextAccounts,
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: maskAccount(updated),
      };
    });
  }

  /** Enables an account (`enabled: true`, clears `disabledReason`). Returns `null` when not found. */
  async enableAccount(id: string): Promise<MaskedAccountRecord | null> {
    return this.mutateStore((doc) => {
      const index = doc.accounts.findIndex((entry) => entry.id === id);
      const existing = index === -1 ? undefined : doc.accounts[index];
      if (existing === undefined) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const updated: AccountRecord = {
        ...existing,
        enabled: true,
        disabledReason: null,
        updatedAt: this.clock().toISOString(),
      };
      const nextAccounts = doc.accounts.slice();
      nextAccounts[index] = updated;
      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: { ...doc.poolMeta },
        accounts: nextAccounts,
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: maskAccount(updated),
      };
    });
  }

  /** Disables an account (`enabled: false`, optional `disabledReason`). Returns `null` when not found. */
  async disableAccount(id: string, reason?: string | null): Promise<MaskedAccountRecord | null> {
    let normalizedReason: string | null = null;
    if (reason !== undefined && reason !== null) {
      if (typeof reason !== 'string') {
        throw new CookieValidationError('Field "reason" must be a string', { param: 'reason' });
      }
      assertNoControlCharacters(reason, 'reason');
      const trimmed = reason.trim();
      normalizedReason = trimmed.length > 0 ? trimmed : null;
    }

    return this.mutateStore((doc) => {
      const index = doc.accounts.findIndex((entry) => entry.id === id);
      const existing = index === -1 ? undefined : doc.accounts[index];
      if (existing === undefined) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const updated: AccountRecord = {
        ...existing,
        enabled: false,
        disabledReason: normalizedReason,
        updatedAt: this.clock().toISOString(),
      };
      const nextAccounts = doc.accounts.slice();
      nextAccounts[index] = updated;
      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: { ...doc.poolMeta },
        accounts: nextAccounts,
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: maskAccount(updated),
      };
    });
  }

  /**
   * Permanently removes an account from `storage/accounts.json` without decrementing `poolMeta` totals.
   * Returns `true` if deleted, or `false` when the account ID does not exist.
   */
  async deleteAccount(id: string): Promise<boolean> {
    return this.mutateStore((doc) => {
      const index = doc.accounts.findIndex((entry) => entry.id === id);
      if (index === -1) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: false,
          write: false,
        };
      }

      const nextAccounts = doc.accounts.filter((entry) => entry.id !== id);
      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: { ...doc.poolMeta },
        accounts: nextAccounts,
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: true,
      };
    });
  }

  /**
   * Atomically resets every account currently assigned to `proxyId` back to `"direct"`,
   * updates their `updatedAt` timestamps, skips disk write if zero accounts match,
   * and returns the exact list of affected account IDs.
   */
  async resetProxyAssignments(proxyId: string): Promise<string[]> {
    if (proxyId.trim().length === 0 || proxyId === DEFAULT_PROXY_ID) {
      await this.initialize();
      return [];
    }

    return this.mutateStore((doc) => {
      const resetAccountIds: string[] = [];
      let now: string | undefined;

      const nextAccounts = doc.accounts.map((entry) => {
        if (entry.proxyId !== proxyId) {
          return entry;
        }
        resetAccountIds.push(entry.id);
        if (now === undefined) {
          now = this.clock().toISOString();
        }
        return {
          ...entry,
          proxyId: DEFAULT_PROXY_ID,
          updatedAt: now,
        };
      });

      if (resetAccountIds.length === 0) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: [],
          write: false,
        };
      }

      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: { ...doc.poolMeta },
        accounts: nextAccounts,
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: resetAccountIds,
      };
    });
  }

  /**
   * Exports the complete unmasked account pool payload for admin backup/migration.
   * Must ONLY be exposed on `POST /admin/api/accounts/export`.
   */
  async exportPool(): Promise<PoolExportPayload> {
    await this.initialize();
    return {
      version: 1,
      exportedAt: this.clock().toISOString(),
      poolMeta: { ...this.cachedDoc.poolMeta },
      accounts: structuredClone(this.cachedDoc.accounts),
    };
  }

  /**
   * Validates and atomically imports an exported pool JSON payload (`{ accounts: [...] }`).
   * Defaults missing `proxyId` to `"direct"`, `plan`/`tokenCredit` to `null`, skips duplicate `hatch_sess`,
   * and preserves valid metadata/stats for lossless backup round-trips.
   */
  async importPool(payload: unknown): Promise<BulkImportSummary> {
    if (!isPlainRecord(payload) || !Array.isArray(payload['accounts'])) {
      throw new CookieValidationError('Pool import payload must be an object with an "accounts" array', {
        param: 'accounts',
      });
    }

    const rawAccounts = payload['accounts'];
    const rawPoolMeta = payload['poolMeta'];

    return this.mutateStore((doc) => {
      const existingIds = new Set(doc.accounts.map((entry) => entry.id));
      const seenHatchSess = new Set(doc.accounts.map((entry) => entry.cookies.hatch_sess));
      const now = this.clock().toISOString();

      const createdRecords: AccountRecord[] = [];
      const errors: ImportErrorRow[] = [];

      for (let index = 0; index < rawAccounts.length; index += 1) {
        const line = index + 1;
        const item = rawAccounts[index];
        if (!isPlainRecord(item)) {
          errors.push(this.scrubErrorRow({ line, reason: 'Account entry must be an object' }));
          continue;
        }

        try {
          let cookies: AccountCookies;
          let label: string;
          let proxyId: string;

          if (isPlainRecord(item['cookies'])) {
            cookies = parseAccountCookiesRecord(item['cookies']);
            label = normalizeOptionalString(item['label'], 'label', '');
            proxyId = normalizeOptionalString(item['proxyId'], 'proxyId', DEFAULT_PROXY_ID);
          } else {
            const parsed = parseStructuredCookieFields({
              hatch_sess: item['hatch_sess'],
              hatch_vml: item['hatch_vml'],
              hatch_gw: item['hatch_gw'],
              hatch_native_auth_device: item['hatch_native_auth_device'],
              label: item['label'],
              proxyId: item['proxyId'],
            });
            cookies = parsed.cookies;
            label = parsed.label;
            proxyId = parsed.proxyId;
          }

          if (seenHatchSess.has(cookies.hatch_sess)) {
            errors.push(this.scrubErrorRow({ line, reason: 'duplicate hatch_sess' }));
            continue;
          }

          const enabled = typeof item['enabled'] === 'boolean' ? item['enabled'] : true;
          const disabledReason =
            typeof item['disabledReason'] === 'string' && item['disabledReason'].trim().length > 0
              ? item['disabledReason'].trim()
              : null;
          if (disabledReason !== null) {
            assertNoControlCharacters(disabledReason, 'disabledReason');
          }

          const videoCapable =
            typeof item['videoCapable'] === 'boolean' ? item['videoCapable'] : true;
          const plan =
            typeof item['plan'] === 'string' && item['plan'].trim().length > 0
              ? item['plan'].trim()
              : null;
          const tokenCredit =
            typeof item['tokenCredit'] === 'number' && Number.isFinite(item['tokenCredit'])
              ? item['tokenCredit']
              : null;

          const id = generateUniqueAccountId(existingIds);
          existingIds.add(id);
          seenHatchSess.add(cookies.hatch_sess);

          createdRecords.push({
            id,
            label,
            cookies,
            enabled,
            disabledReason,
            proxyId,
            videoCapable,
            plan,
            tokenCredit,
            stats: normalizeImportedStats(item['stats']),
            keepAlive: normalizeImportedKeepAlive(item['keepAlive'], this.redactor),
            createdAt: typeof item['createdAt'] === 'string' ? item['createdAt'] : now,
            updatedAt: typeof item['updatedAt'] === 'string' ? item['updatedAt'] : now,
          });
        } catch (error: unknown) {
          if (error instanceof CookieValidationError) {
            if (error.fatalControlChar) {
              throw error;
            }
            errors.push(this.scrubErrorRow({ line, reason: error.message }));
            continue;
          }
          throw error;
        }
      }

      let nextPoolMeta: PoolMeta = { ...doc.poolMeta };
      const poolWasEmpty =
        doc.accounts.length === 0 &&
        doc.poolMeta.totalRequests === 0 &&
        doc.poolMeta.totalSuccesses === 0 &&
        doc.poolMeta.totalFailures === 0;
      if (poolWasEmpty && createdRecords.length > 0 && isPlainRecord(rawPoolMeta)) {
        nextPoolMeta = {
          totalRequests: isNonNegativeInteger(rawPoolMeta['totalRequests'])
            ? rawPoolMeta['totalRequests']
            : 0,
          totalSuccesses: isNonNegativeInteger(rawPoolMeta['totalSuccesses'])
            ? rawPoolMeta['totalSuccesses']
            : 0,
          totalFailures: isNonNegativeInteger(rawPoolMeta['totalFailures'])
            ? rawPoolMeta['totalFailures']
            : 0,
        };
      }

      if (createdRecords.length === 0) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: {
            importedCount: 0,
            failedCount: errors.length,
            accounts: [],
            errors,
          },
          write: false,
        };
      }

      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: nextPoolMeta,
        accounts: [...doc.accounts, ...createdRecords],
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: {
          importedCount: createdRecords.length,
          failedCount: errors.length,
          accounts: createdRecords.map(maskAccount),
          errors,
        },
      };
    });
  }

  /**
   * Selects the least-recently-used eligible account (`enabled === true` and
   * `keepAlive.lastStatus !== "session_expired"`), stamps `stats.lastUsedAt`
   * using the configured clock, persists atomically, and returns a cloned
   * internal record (or `null` when no eligible accounts exist).
   */
  async pickAccount(options?: PickAccountOptions): Promise<AccountRecord | null> {
    return this.mutateStore((doc) => {
      let bestIndex = -1;
      let bestAccount: AccountRecord | undefined;

      for (let index = 0; index < doc.accounts.length; index += 1) {
        const candidate = doc.accounts[index];
        if (candidate === undefined || !isAccountEligibleForLru(candidate, options)) {
          continue;
        }
        if (bestAccount === undefined || compareLruPriority(candidate, bestAccount) < 0) {
          bestIndex = index;
          bestAccount = candidate;
        }
      }

      if (bestIndex === -1 || bestAccount === undefined) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const now = this.clock().toISOString();
      const updated: AccountRecord = {
        ...bestAccount,
        stats: {
          ...bestAccount.stats,
          lastUsedAt: now,
        },
        updatedAt: now,
      };

      const nextAccounts = doc.accounts.slice();
      nextAccounts[bestIndex] = updated;
      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: { ...doc.poolMeta },
        accounts: nextAccounts,
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: structuredClone(updated),
      };
    });
  }

  /**
   * Atomically increments `requestCount` and `successCount` for an account and
   * cumulative `poolMeta.totalRequests` / `poolMeta.totalSuccesses`.
   * Returns the updated masked account record, or `null` if the account does not exist.
   */
  async recordSuccess(id: string): Promise<MaskedAccountRecord | null> {
    return this.recordOutcome(id, 'success');
  }

  /**
   * Atomically increments `requestCount` and `failureCount` for an account and
   * cumulative `poolMeta.totalRequests` / `poolMeta.totalFailures`.
   * Returns the updated masked account record, or `null` if the account does not exist.
   */
  async recordFailure(id: string): Promise<MaskedAccountRecord | null> {
    return this.recordOutcome(id, 'failure');
  }

  /** Returns the persisted cumulative `poolMeta` counters. */
  async getPoolMeta(): Promise<PoolMeta> {
    await this.initialize();
    return { ...this.cachedDoc.poolMeta };
  }

  /** Returns live pool counts (`total`, `enabled`, `disabled`) from the synchronized in-memory cache. */
  getHealthCounts(): PoolHealthCounts {
    let enabled = 0;
    for (const account of this.cachedDoc.accounts) {
      if (account.enabled) {
        enabled += 1;
      }
    }
    const total = this.cachedDoc.accounts.length;
    return {
      total,
      enabled,
      disabled: total - enabled,
    };
  }

  /** Ensures the store is loaded and returns full pool summary metrics for `GET /admin/api/dashboard`. */
  async getDashboardSummary(): Promise<PoolDashboardSummary> {
    await this.initialize();
    let enabled = 0;
    let healthy = 0;
    let expired = 0;

    for (const account of this.cachedDoc.accounts) {
      if (account.keepAlive.lastStatus === 'session_expired') {
        expired += 1;
      }
      if (account.enabled) {
        enabled += 1;
        if (
          account.keepAlive.lastStatus !== 'session_expired' &&
          account.keepAlive.lastStatus !== 'error'
        ) {
          healthy += 1;
        }
      }
    }

    const total = this.cachedDoc.accounts.length;
    return {
      total,
      enabled,
      disabled: total - enabled,
      healthy,
      expired,
      totalRequests: this.cachedDoc.poolMeta.totalRequests,
      totalSuccesses: this.cachedDoc.poolMeta.totalSuccesses,
      totalFailures: this.cachedDoc.poolMeta.totalFailures,
    };
  }

  private async recordOutcome(
    id: string,
    outcome: 'success' | 'failure',
  ): Promise<MaskedAccountRecord | null> {
    return this.mutateStore((doc) => {
      const index = doc.accounts.findIndex((entry) => entry.id === id);
      const existing = index === -1 ? undefined : doc.accounts[index];
      if (existing === undefined) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const isSuccess = outcome === 'success';
      const updated: AccountRecord = {
        ...existing,
        stats: {
          ...existing.stats,
          requestCount: existing.stats.requestCount + 1,
          successCount: existing.stats.successCount + (isSuccess ? 1 : 0),
          failureCount: existing.stats.failureCount + (isSuccess ? 0 : 1),
        },
        updatedAt: this.clock().toISOString(),
      };

      const nextAccounts = doc.accounts.slice();
      nextAccounts[index] = updated;
      const nextDoc: AccountsStoreDocument = {
        version: 1,
        poolMeta: {
          totalRequests: doc.poolMeta.totalRequests + 1,
          totalSuccesses: doc.poolMeta.totalSuccesses + (isSuccess ? 1 : 0),
          totalFailures: doc.poolMeta.totalFailures + (isSuccess ? 0 : 1),
        },
        accounts: nextAccounts,
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: maskAccount(updated),
      };
    });
  }

  private mutateStore<R>(
    mutator: (doc: AccountsStoreDocument) => {
      readonly nextState: AccountsStoreDocument;
      readonly result: R;
      readonly write?: boolean;
    },
  ): Promise<R> {
    return this.store.mutate((rawDoc) => {
      const { doc, changed: migrated } = sanitizeAccountsDocument(rawDoc);
      const outcome = mutator(doc);
      return {
        nextState: outcome.nextState,
        result: outcome.result,
        write: outcome.write !== false || migrated,
      };
    });
  }

  private scrubErrorRow(row: ImportErrorRow): ImportErrorRow {
    if (this.redactor !== undefined) {
      return this.redactor.redactImportErrorRow(row);
    }
    return row;
  }

  private syncCache(doc: AccountsStoreDocument): void {
    this.cachedDoc = structuredClone(doc);
    this.initialized = true;
    this.syncRedactorSecrets(doc.accounts);
  }

  private syncRedactorSecrets(accounts: readonly AccountRecord[]): void {
    if (this.redactor === undefined) {
      return;
    }

    const nextSecrets = new Set<string>();
    for (const account of accounts) {
      for (const secret of extractCookieSecretValues(account.cookies)) {
        nextSecrets.add(secret);
      }
    }

    for (const oldSecret of this.registeredCookieSecrets) {
      if (!nextSecrets.has(oldSecret)) {
        this.redactor.unregisterSecret(oldSecret);
        this.registeredCookieSecrets.delete(oldSecret);
      }
    }

    for (const secret of nextSecrets) {
      if (!this.registeredCookieSecrets.has(secret)) {
        this.redactor.registerSecret(secret);
        this.registeredCookieSecrets.add(secret);
      }
    }
  }
}
