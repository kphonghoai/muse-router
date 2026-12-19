import type { Clock } from '../pool/account-pool.ts';
import { JsonStore } from './json-store.ts';

/** Default retention TTL for persisted idempotency entries (24 hours). */
export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** Default maximum number of persisted idempotency entries before oldest-first eviction. */
export const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 1000;

/** Strict subset of HTTP response headers persisted in `storage/idempotency.json`. */
export interface IdempotencyPersistedHeaders {
  readonly 'Content-Type'?: string;
  readonly 'X-Request-Id'?: string;
}

/** Lifecycle status of a persisted idempotency record. */
export type IdempotencyRecordStatus = 'in_progress' | 'completed';

/** Persisted idempotency record keyed by `(apiKeyId, idempotencyKey)`. */
export interface IdempotencyRecord {
  readonly apiKeyId: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
  readonly status: IdempotencyRecordStatus;
  readonly statusCode?: number;
  readonly headers?: IdempotencyPersistedHeaders;
  readonly body?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Narrowed completed idempotency record safe for direct HTTP response replay. */
export interface CompletedIdempotencyRecord extends IdempotencyRecord {
  readonly status: 'completed';
  readonly statusCode: number;
  readonly headers: IdempotencyPersistedHeaders;
  readonly body: string;
}

/** Terminal response payload saved when an idempotent handler completes. */
export interface IdempotencyResponseSnapshot {
  readonly statusCode: number;
  readonly headers: IdempotencyPersistedHeaders;
  readonly body: string;
}

/** Outcome returned by {@link IdempotencyStore.begin}. */
export type IdempotencyBeginResult =
  | { readonly kind: 'started'; readonly record: IdempotencyRecord }
  | { readonly kind: 'replay'; readonly record: CompletedIdempotencyRecord }
  | { readonly kind: 'conflict'; readonly reason: 'in_progress' | 'fingerprint_mismatch' };

/** Persisted JSON schema for `storage/idempotency.json`. */
export interface IdempotencyStoreDocument {
  readonly version: 1;
  readonly entries: IdempotencyRecord[];
}

/** Configuration options for constructing an {@link IdempotencyStore}. */
export interface IdempotencyStoreOptions {
  readonly filePath: string;
  readonly clock?: Clock;
  readonly ttlMs?: number;
  readonly maxEntries?: number;
}

function createEmptyDocument(): IdempotencyStoreDocument {
  return {
    version: 1,
    entries: [],
  };
}

function isCompletedRecord(record: IdempotencyRecord): record is CompletedIdempotencyRecord {
  return (
    record.status === 'completed' &&
    typeof record.statusCode === 'number' &&
    typeof record.body === 'string' &&
    record.headers !== undefined
  );
}

function sanitizePersistedHeaders(
  headers: IdempotencyPersistedHeaders,
): IdempotencyPersistedHeaders {
  const contentType = headers['Content-Type'];
  const requestId = headers['X-Request-Id'];
  return {
    ...(typeof contentType === 'string' && contentType.length > 0
      ? { 'Content-Type': contentType }
      : {}),
    ...(typeof requestId === 'string' && requestId.length > 0
      ? { 'X-Request-Id': requestId }
      : {}),
  };
}

function matchesKey(
  record: IdempotencyRecord,
  apiKeyId: string,
  idempotencyKey: string,
): boolean {
  return record.apiKeyId === apiKeyId && record.idempotencyKey === idempotencyKey;
}

function pruneExpiredEntries(
  entries: readonly IdempotencyRecord[],
  nowMs: number,
  ttlMs: number,
): { readonly entries: IdempotencyRecord[]; readonly changed: boolean } {
  const active: IdempotencyRecord[] = [];
  let changed = false;

  for (const entry of entries) {
    const createdMs = Date.parse(entry.createdAt);
    if (!Number.isFinite(createdMs) || nowMs - createdMs >= ttlMs) {
      changed = true;
      continue;
    }
    active.push(entry);
  }

  return { entries: active, changed };
}

function evictOldestIfOverLimit(
  entries: readonly IdempotencyRecord[],
  maxEntries: number,
  protectedApiKeyId: string,
  protectedKey: string,
): IdempotencyRecord[] {
  if (entries.length <= maxEntries) {
    return entries.slice();
  }

  const indexed = entries.map((entry, index) => ({
    entry,
    index,
    createdMs: Date.parse(entry.createdAt),
    isProtected: matchesKey(entry, protectedApiKeyId, protectedKey),
  }));

  const removable = indexed
    .filter((item) => !item.isProtected)
    .sort((left, right) => {
      if (left.createdMs !== right.createdMs) {
        return left.createdMs - right.createdMs;
      }
      return left.index - right.index;
    });

  const overflowCount = entries.length - maxEntries;
  const dropIndexes = new Set<number>(
    removable.slice(0, overflowCount).map((item) => item.index),
  );

  const kept: IdempotencyRecord[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry !== undefined && !dropIndexes.has(index)) {
      kept.push(entry);
    }
  }
  return kept;
}

/**
 * Atomic JSON-backed store for `/v1/*` `Idempotency-Key` records (`storage/idempotency.json`).
 * Keys entries by `(apiKeyId, idempotencyKey)`, persists `in_progress` markers prior to handler
 * execution, enforces 24-hour TTL expiration, and evicts oldest entries above 1,000 records.
 */
export class IdempotencyStore {
  private readonly store: JsonStore<IdempotencyStoreDocument>;
  private readonly clock: Clock;
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options: IdempotencyStoreOptions) {
    const ttlMs = options.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
    const maxEntries = options.maxEntries ?? DEFAULT_IDEMPOTENCY_MAX_ENTRIES;
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
      throw new Error(`ttlMs must be a positive integer, got ${ttlMs}`);
    }
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new Error(`maxEntries must be a positive integer, got ${maxEntries}`);
    }

    this.store = new JsonStore<IdempotencyStoreDocument>({
      filePath: options.filePath,
      defaultValue: createEmptyDocument,
    });
    this.clock = options.clock ?? (() => new Date());
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  /**
   * Atomically checks for an existing active entry for `(apiKeyId, idempotencyKey)` and either:
   * - returns `replay` for a completed entry with matching `fingerprint`,
   * - returns `conflict` for an `in_progress` entry or mismatched `fingerprint`, or
   * - persists a new `in_progress` entry (enforcing TTL and max-entry eviction) and returns `started`.
   */
  async begin(
    apiKeyId: string,
    idempotencyKey: string,
    fingerprint: string,
  ): Promise<IdempotencyBeginResult> {
    return this.store.mutate<IdempotencyBeginResult>((doc) => {
      const now = this.clock();
      const nowMs = now.getTime();
      const nowIso = now.toISOString();
      const pruned = pruneExpiredEntries(doc.entries, nowMs, this.ttlMs);

      const existing = pruned.entries.find((entry) =>
        matchesKey(entry, apiKeyId, idempotencyKey),
      );
      if (existing !== undefined) {
        const nextDoc: IdempotencyStoreDocument = {
          version: 1,
          entries: pruned.entries,
        };
        if (existing.status === 'in_progress') {
          return {
            nextState: nextDoc,
            result: { kind: 'conflict', reason: 'in_progress' },
            write: pruned.changed,
          };
        }
        if (existing.fingerprint !== fingerprint) {
          return {
            nextState: nextDoc,
            result: { kind: 'conflict', reason: 'fingerprint_mismatch' },
            write: pruned.changed,
          };
        }
        if (isCompletedRecord(existing)) {
          return {
            nextState: nextDoc,
            result: { kind: 'replay', record: structuredClone(existing) },
            write: pruned.changed,
          };
        }
      }

      const newRecord: IdempotencyRecord = {
        apiKeyId,
        idempotencyKey,
        fingerprint,
        status: 'in_progress',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const withNew = [...pruned.entries, newRecord];
      const bounded = evictOldestIfOverLimit(withNew, this.maxEntries, apiKeyId, idempotencyKey);

      return {
        nextState: {
          version: 1,
          entries: bounded,
        },
        result: { kind: 'started', record: structuredClone(newRecord) },
      };
    });
  }

  /**
   * Transitions an `in_progress` record to `completed` with its terminal status code,
   * filtered headers (`Content-Type` and `X-Request-Id` only), and UTF-8 body.
   */
  async complete(
    apiKeyId: string,
    idempotencyKey: string,
    response: IdempotencyResponseSnapshot,
  ): Promise<CompletedIdempotencyRecord | null> {
    return this.store.mutate((doc) => {
      const now = this.clock();
      const nowMs = now.getTime();
      const nowIso = now.toISOString();
      const pruned = pruneExpiredEntries(doc.entries, nowMs, this.ttlMs);

      const index = pruned.entries.findIndex((entry) =>
        matchesKey(entry, apiKeyId, idempotencyKey),
      );
      const existing = index === -1 ? undefined : pruned.entries[index];
      if (existing === undefined) {
        return {
          nextState: { version: 1, entries: pruned.entries },
          result: null,
          write: pruned.changed,
        };
      }

      const completed: CompletedIdempotencyRecord = {
        apiKeyId: existing.apiKeyId,
        idempotencyKey: existing.idempotencyKey,
        fingerprint: existing.fingerprint,
        status: 'completed',
        statusCode: response.statusCode,
        headers: sanitizePersistedHeaders(response.headers),
        body: response.body,
        createdAt: existing.createdAt,
        updatedAt: nowIso,
      };

      const nextEntries = pruned.entries.slice();
      nextEntries[index] = completed;

      return {
        nextState: {
          version: 1,
          entries: nextEntries,
        },
        result: structuredClone(completed),
      };
    });
  }

  /**
   * Removes an idempotency record (used when a handler fails or produces a `429`/`>=500`
   * response that must NOT be cached).
   */
  async release(apiKeyId: string, idempotencyKey: string): Promise<boolean> {
    return this.store.mutate((doc) => {
      const nowMs = this.clock().getTime();
      const pruned = pruneExpiredEntries(doc.entries, nowMs, this.ttlMs);
      const nextEntries = pruned.entries.filter(
        (entry) => !matchesKey(entry, apiKeyId, idempotencyKey),
      );
      const removed = nextEntries.length !== pruned.entries.length;

      return {
        nextState: {
          version: 1,
          entries: nextEntries,
        },
        result: removed,
        write: removed || pruned.changed,
      };
    });
  }

  /** Returns the current number of active (non-expired) idempotency entries in the store. */
  async size(): Promise<number> {
    const doc = await this.store.read();
    const pruned = pruneExpiredEntries(doc.entries, this.clock().getTime(), this.ttlMs);
    return pruned.entries.length;
  }
}
