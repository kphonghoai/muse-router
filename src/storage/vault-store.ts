import crypto from 'node:crypto';

import { validationError } from '../errors/station-error.ts';
import type { Clock } from '../pool/account-pool.ts';
import { JsonStore, type JsonStoreFs } from './json-store.ts';

const VAULT_ID_BYTES = 8;

/** Maximum number of credential vault entries allowed in `storage/vault.json`. */
export const MAX_VAULT_ENTRIES = 50;

/** Persisted credential vault entry stored in `storage/vault.json` (server-side only). */
export interface VaultEntryRecord {
  readonly id: string;
  readonly label: string;
  readonly email: string;
  readonly password: string | null;
  readonly accountId: string | null;
  readonly note: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Top-level JSON envelope persisted in `storage/vault.json`. */
export interface VaultStoreDocument {
  readonly version: 1;
  readonly entries: VaultEntryRecord[];
}

/** Input payload accepted by {@link VaultStore.create}. */
export interface CreateVaultEntryInput {
  readonly label: string;
  readonly email: string;
  readonly password?: string | null;
  readonly accountId?: string | null;
  readonly note?: string;
}

/**
 * Patch payload accepted by {@link VaultStore.update}.
 * At the store layer, `password: undefined` preserves the existing value,
 * a string (including `''`) replaces it verbatim, and `null` clears it to `null`.
 */
export interface UpdateVaultEntryInput {
  readonly label?: string;
  readonly email?: string;
  readonly password?: string | null;
  readonly accountId?: string | null;
  readonly note?: string;
}

/** Configuration options for constructing a {@link VaultStore}. */
export interface VaultStoreOptions {
  readonly filePath: string;
  readonly clock?: Clock;
  readonly fsOps?: JsonStoreFs;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly renameMaxAttempts?: number;
  readonly renameBaseDelayMs?: number;
}

function createEmptyDocument(): VaultStoreDocument {
  return {
    version: 1,
    entries: [],
  };
}

function generateUniqueVaultId(existingIds: ReadonlySet<string>): string {
  let candidate = `vlt_${crypto.randomBytes(VAULT_ID_BYTES).toString('hex')}`;
  while (existingIds.has(candidate)) {
    candidate = `vlt_${crypto.randomBytes(VAULT_ID_BYTES).toString('hex')}`;
  }
  return candidate;
}

/**
 * Atomic persistence store for server-side account login vault entries
 * (`storage/vault.json`), backed by {@link JsonStore}.
 */
export class VaultStore {
  private readonly store: JsonStore<VaultStoreDocument>;
  private readonly clock: Clock;

  constructor(options: VaultStoreOptions) {
    this.store = new JsonStore<VaultStoreDocument>({
      filePath: options.filePath,
      defaultValue: createEmptyDocument,
      fsOps: options.fsOps,
      sleep: options.sleep,
      renameMaxAttempts: options.renameMaxAttempts,
      renameBaseDelayMs: options.renameBaseDelayMs,
    });
    this.clock = options.clock ?? (() => new Date());
  }

  /** Ensures `storage/vault.json` exists on disk (auto-initializing an empty document if missing). */
  async initialize(): Promise<void> {
    await this.store.read();
  }

  /**
   * Atomically creates and persists a new {@link VaultEntryRecord}.
   * Throws a validation error when the vault already holds {@link MAX_VAULT_ENTRIES} entries.
   */
  async create(input: CreateVaultEntryInput): Promise<VaultEntryRecord> {
    return this.store.mutate((doc) => {
      if (doc.entries.length >= MAX_VAULT_ENTRIES) {
        throw validationError(`Account vault limit of ${MAX_VAULT_ENTRIES} entries reached`);
      }

      const existingIds = new Set(doc.entries.map((entry) => entry.id));
      const id = generateUniqueVaultId(existingIds);
      const nowIso = this.clock().toISOString();

      const record: VaultEntryRecord = {
        id,
        label: input.label,
        email: input.email,
        password: input.password !== undefined ? input.password : null,
        accountId: input.accountId !== undefined ? input.accountId : null,
        note: input.note !== undefined ? input.note : '',
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      return {
        nextState: {
          version: 1,
          entries: [...doc.entries, record],
        },
        result: structuredClone(record),
      };
    });
  }

  /** Looks up a persisted {@link VaultEntryRecord} by `id`, or returns `null` when absent. */
  async get(id: string): Promise<VaultEntryRecord | null> {
    const doc = await this.store.read();
    const found = doc.entries.find((entry) => entry.id === id);
    return found !== undefined ? structuredClone(found) : null;
  }

  /** Lists all persisted {@link VaultEntryRecord} entries in stored order. */
  async list(): Promise<VaultEntryRecord[]> {
    const doc = await this.store.read();
    return structuredClone(doc.entries);
  }

  /**
   * Atomically updates a persisted {@link VaultEntryRecord}.
   * Returns `null` without writing when `id` does not exist.
   */
  async update(id: string, patch: UpdateVaultEntryInput): Promise<VaultEntryRecord | null> {
    return this.store.mutate((doc) => {
      const targetIndex = doc.entries.findIndex((entry) => entry.id === id);
      if (targetIndex === -1) {
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const existing = doc.entries[targetIndex];
      if (existing === undefined) {
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const updated: VaultEntryRecord = {
        ...existing,
        label: patch.label !== undefined ? patch.label : existing.label,
        email: patch.email !== undefined ? patch.email : existing.email,
        password: patch.password !== undefined ? patch.password : existing.password,
        accountId: patch.accountId !== undefined ? patch.accountId : existing.accountId,
        note: patch.note !== undefined ? patch.note : existing.note,
        updatedAt: this.clock().toISOString(),
      };

      const nextEntries = doc.entries.slice();
      nextEntries[targetIndex] = updated;

      return {
        nextState: {
          version: 1,
          entries: nextEntries,
        },
        result: structuredClone(updated),
      };
    });
  }

  /**
   * Atomically removes a persisted {@link VaultEntryRecord} by `id` and returns the deleted record.
   * Returns `null` without writing when `id` does not exist.
   */
  async remove(id: string): Promise<VaultEntryRecord | null> {
    return this.store.mutate((doc) => {
      const targetIndex = doc.entries.findIndex((entry) => entry.id === id);
      if (targetIndex === -1) {
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const removed = doc.entries[targetIndex];
      if (removed === undefined) {
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const nextEntries = doc.entries.slice();
      nextEntries.splice(targetIndex, 1);

      return {
        nextState: {
          version: 1,
          entries: nextEntries,
        },
        result: structuredClone(removed),
      };
    });
  }
}
