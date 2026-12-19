import crypto from 'node:crypto';

import { validationError } from '../errors/station-error.ts';
import type { SecretRedactor } from '../logger.ts';
import type { AccountPool } from '../pool/account-pool.ts';
import { JsonStore } from '../storage/json-store.ts';
import { parseBulkProxies } from './bulk-parser.ts';
import {
  buildProxyDedupeKey,
  maskProxy,
  validateCreateProxyInput,
} from './proxy-validator.ts';
import type {
  BulkProxyImportSummary,
  MaskedProxyRecord,
  ProxiesStoreDocument,
  ProxyRecord,
  ProxyTestResult,
} from './types.ts';

const PROXY_ID_BYTES = 8;

/** Injectable clock returning the current timestamp for deterministic testing. */
export type ProxyClock = () => Date;

/** Construction options accepted by {@link ProxyRegistry}. */
export interface ProxyRegistryOptions {
  readonly filePath: string;
  readonly clock?: ProxyClock;
  readonly redactor?: SecretRedactor;
  readonly accountPool?: AccountPool;
}

/** Result payload returned when a proxy is successfully deleted. */
export interface DeleteProxyResult {
  readonly deleted: true;
  readonly id: string;
  readonly resetAccountIds: string[];
}

function createEmptyProxiesDocument(): ProxiesStoreDocument {
  return {
    version: 1,
    proxies: [],
  };
}

function generateUniqueProxyId(existingIds: ReadonlySet<string>): string {
  let candidate = `prx_${crypto.randomBytes(PROXY_ID_BYTES).toString('hex')}`;
  while (existingIds.has(candidate)) {
    candidate = `prx_${crypto.randomBytes(PROXY_ID_BYTES).toString('hex')}`;
  }
  return candidate;
}

function collectPasswordSecrets(proxies: readonly ProxyRecord[]): Set<string> {
  const secrets = new Set<string>();
  for (const proxy of proxies) {
    if (proxy.password === null || proxy.password.length === 0) {
      continue;
    }
    secrets.add(proxy.password);
    const encoded = encodeURIComponent(proxy.password);
    if (encoded !== proxy.password) {
      secrets.add(encoded);
    }
    const basicToken = Buffer.from(
      `${proxy.username ?? ''}:${proxy.password}`,
      'utf8',
    ).toString('base64');
    if (basicToken.length > 0) {
      secrets.add(basicToken);
    }
  }
  return secrets;
}

/**
 * Persistent HTTP Proxy Registry backed by an atomic {@link JsonStore} (`storage/proxies.json`).
 * Manages validated proxy creation, presence-flag masked reads, patch-only `lastTest` updates,
 * automatic `SecretRedactor` synchronization for raw and URL-encoded proxy passwords, and
 * atomic delete-while-assigned coordination with {@link AccountPool}.
 */
export class ProxyRegistry {
  private readonly store: JsonStore<ProxiesStoreDocument>;
  private readonly clock: ProxyClock;
  private readonly redactor: SecretRedactor | undefined;
  private readonly accountPool: AccountPool | undefined;
  private readonly registeredPasswordSecrets = new Set<string>();
  private cachedDoc: ProxiesStoreDocument = createEmptyProxiesDocument();
  private initialized = false;

  constructor(options: ProxyRegistryOptions) {
    this.store = new JsonStore<ProxiesStoreDocument>({
      filePath: options.filePath,
      defaultValue: createEmptyProxiesDocument,
    });
    this.clock = options.clock ?? (() => new Date());
    this.redactor = options.redactor;
    this.accountPool = options.accountPool;
  }

  /**
   * Loads `storage/proxies.json` into the synchronized in-memory cache (auto-creating
   * the initial file if missing) and registers all persisted proxy passwords with `SecretRedactor`.
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    const doc = await this.store.read();
    this.syncCache(doc);
  }

  /**
   * Validates and atomically creates a single HTTP proxy record, registers its password
   * with `SecretRedactor`, and returns the masked record (`hasPassword`, never `password`).
   */
  async createProxy(input: unknown): Promise<MaskedProxyRecord> {
    const validated = validateCreateProxyInput(input);

    return this.store.mutate((doc) => {
      const existingIds = new Set(doc.proxies.map((entry) => entry.id));
      const now = this.clock().toISOString();
      const record: ProxyRecord = {
        id: generateUniqueProxyId(existingIds),
        displayName: validated.displayName,
        type: validated.type,
        host: validated.host,
        port: validated.port,
        username: validated.username,
        password: validated.password,
        createdAt: now,
        updatedAt: now,
        lastTest: null,
      };

      const nextDoc: ProxiesStoreDocument = {
        version: 1,
        proxies: [...doc.proxies, record],
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: maskProxy(record),
      };
    });
  }

  /**
   * Parses multi-line bulk proxy text, deduplicates against existing stored proxies and
   * within the same batch, atomically persists all valid newly imported proxies in a single
   * {@link JsonStore} transaction, registers their passwords with `SecretRedactor`, and
   * returns the masked {@link BulkProxyImportSummary}.
   */
  async importBulk(rawText: string): Promise<BulkProxyImportSummary> {
    if (typeof rawText !== 'string') {
      throw validationError('Field "text" is required and must be a string', {
        param: 'text',
      });
    }

    return this.store.mutate((doc) => {
      const existingKeys = new Set(
        doc.proxies.map((entry) =>
          buildProxyDedupeKey(entry.host, entry.port, entry.username),
        ),
      );
      const parsed = parseBulkProxies(rawText, {
        existingKeys,
        redactor: this.redactor,
      });

      if (parsed.entries.length === 0) {
        this.syncCache(doc);
        return {
          nextState: doc,
          write: false,
          result: {
            importedCount: 0,
            skippedCount: parsed.skippedCount,
            invalidCount: parsed.invalidCount,
            proxies: [],
            errors: parsed.errors,
          },
        };
      }

      const existingIds = new Set(doc.proxies.map((entry) => entry.id));
      const now = this.clock().toISOString();
      const createdRecords: ProxyRecord[] = [];

      for (const entry of parsed.entries) {
        const id = generateUniqueProxyId(existingIds);
        existingIds.add(id);
        createdRecords.push({
          id,
          displayName: entry.input.displayName,
          type: entry.input.type,
          host: entry.input.host,
          port: entry.input.port,
          username: entry.input.username,
          password: entry.input.password,
          createdAt: now,
          updatedAt: now,
          lastTest: null,
        });
      }

      const nextDoc: ProxiesStoreDocument = {
        version: 1,
        proxies: [...doc.proxies, ...createdRecords],
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: {
          importedCount: createdRecords.length,
          skippedCount: parsed.skippedCount,
          invalidCount: parsed.invalidCount,
          proxies: createdRecords.map((record) => maskProxy(record)),
          errors: parsed.errors,
        },
      };
    });
  }

  /**
   * Lists all registered proxies masked strictly via `hasPassword`.
   * Includes derived read-time `assignedAccountCount` when wired to {@link AccountPool}.
   */
  async listProxies(): Promise<MaskedProxyRecord[]> {
    await this.initialize();
    const counts = await this.computeAssignedAccountCounts();
    if (counts === undefined) {
      return this.cachedDoc.proxies.map((record) => maskProxy(record));
    }
    return this.cachedDoc.proxies.map((record) => maskProxy(record, counts.get(record.id) ?? 0));
  }

  /**
   * Returns a single masked proxy by ID, or `null` if not found.
   * Includes derived read-time `assignedAccountCount` when wired to {@link AccountPool}.
   */
  async getProxy(id: string): Promise<MaskedProxyRecord | null> {
    await this.initialize();
    const match = this.cachedDoc.proxies.find((entry) => entry.id === id);
    if (match === undefined) {
      return null;
    }
    const counts = await this.computeAssignedAccountCounts();
    return counts === undefined ? maskProxy(match) : maskProxy(match, counts.get(match.id) ?? 0);
  }

  /**
   * Returns a cloned internal {@link ProxyRecord} including raw `password` for trusted station internals
   * (such as `ProxyTester` and `ProxyTransport`), or `null` when not found.
   */
  async getProxyInternal(id: string): Promise<ProxyRecord | null> {
    await this.initialize();
    const match = this.cachedDoc.proxies.find((entry) => entry.id === id);
    return match === undefined ? null : structuredClone(match);
  }

  /**
   * Returns cloned internal records for all registered proxies for trusted station internals.
   */
  async listProxiesInternal(): Promise<ProxyRecord[]> {
    await this.initialize();
    return structuredClone(this.cachedDoc.proxies);
  }

  /**
   * Atomically patches ONLY `lastTest` and `updatedAt` on an existing proxy inside `JsonStore`'s
   * serialized queue. Scrubs `result.error` via `SecretRedactor` before persistence and acts as
   * a safe no-op (`null`) if the proxy was deleted mid-test.
   */
  async patchLastTest(id: string, result: ProxyTestResult): Promise<MaskedProxyRecord | null> {
    const scrubbedError =
      result.error !== null && this.redactor !== undefined
        ? this.redactor.redactErrorForPersistence(result.error)
        : result.error;

    const sanitizedResult: ProxyTestResult = {
      status: result.status,
      exitIp: result.exitIp,
      countryCode: result.countryCode,
      countryName: result.countryName,
      latencyMs: result.latencyMs,
      testedAt: result.testedAt,
      error: scrubbedError,
    };

    return this.store.mutate((doc) => {
      const index = doc.proxies.findIndex((entry) => entry.id === id);
      const existing = index === -1 ? undefined : doc.proxies[index];
      if (existing === undefined) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const updated: ProxyRecord = {
        ...existing,
        lastTest: sanitizedResult,
        updatedAt: this.clock().toISOString(),
      };

      const nextProxies = doc.proxies.slice();
      nextProxies[index] = updated;
      const nextDoc: ProxiesStoreDocument = {
        version: 1,
        proxies: nextProxies,
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: maskProxy(updated),
      };
    });
  }

  /**
   * Atomically removes a proxy from `storage/proxies.json`, unregisters its password from
   * `SecretRedactor` only if unused by remaining proxies, and resets all accounts assigned
   * to the deleted proxy back to `"direct"` via {@link AccountPool.resetProxyAssignments}.
   * Returns `null` without modifying accounts when the proxy ID does not exist.
   */
  async deleteProxy(id: string): Promise<DeleteProxyResult | null> {
    const removed = await this.store.mutate((doc) => {
      const index = doc.proxies.findIndex((entry) => entry.id === id);
      if (index === -1) {
        this.syncCache(doc);
        return {
          nextState: doc,
          result: false,
          write: false,
        };
      }

      const nextProxies = doc.proxies.filter((entry) => entry.id !== id);
      const nextDoc: ProxiesStoreDocument = {
        version: 1,
        proxies: nextProxies,
      };
      this.syncCache(nextDoc);

      return {
        nextState: nextDoc,
        result: true,
      };
    });

    if (!removed) {
      return null;
    }

    const resetAccountIds =
      this.accountPool !== undefined ? await this.accountPool.resetProxyAssignments(id) : [];

    return {
      deleted: true,
      id,
      resetAccountIds,
    };
  }

  private async computeAssignedAccountCounts(): Promise<Map<string, number> | undefined> {
    if (this.accountPool === undefined) {
      return undefined;
    }
    const accounts = await this.accountPool.listAccounts();
    const counts = new Map<string, number>();
    for (const account of accounts) {
      counts.set(account.proxyId, (counts.get(account.proxyId) ?? 0) + 1);
    }
    return counts;
  }

  private syncCache(doc: ProxiesStoreDocument): void {
    this.cachedDoc = structuredClone(doc);
    this.initialized = true;
    this.syncRedactorSecrets(doc.proxies);
  }

  private syncRedactorSecrets(proxies: readonly ProxyRecord[]): void {
    if (this.redactor === undefined) {
      return;
    }

    const nextSecrets = collectPasswordSecrets(proxies);

    for (const oldSecret of this.registeredPasswordSecrets) {
      if (!nextSecrets.has(oldSecret)) {
        this.redactor.unregisterSecret(oldSecret);
        this.registeredPasswordSecrets.delete(oldSecret);
      }
    }

    for (const secret of nextSecrets) {
      if (!this.registeredPasswordSecrets.has(secret)) {
        this.redactor.registerSecret(secret);
        this.registeredPasswordSecrets.add(secret);
      }
    }
  }
}
