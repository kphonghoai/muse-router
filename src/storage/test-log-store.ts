import crypto from 'node:crypto';

import { SecretRedactor } from '../logger.ts';
import type { Clock } from '../pool/account-pool.ts';
import { JsonStore } from './json-store.ts';

/** Default maximum number of persisted test-log entries retained in FIFO order. */
export const DEFAULT_TEST_LOG_MAX_ENTRIES = 1000;

const TEST_LOG_ID_BYTES = 8;

/** Diagnostic test category shared across proxy, cookie, and video tests. */
export type TestLogType = 'proxy' | 'cookie' | 'video';

/** Network route used during a diagnostic test. */
export type TestLogRoute = 'direct' | 'proxy';

/** Normalized diagnostic classification persisted in `storage/test-logs.json`. */
export type TestLogClassification =
  | 'ok'
  | 'failed'
  | 'region_blocked'
  | 'session_expired'
  | 'error';

/** Authoritative shared test-log record stored in `storage/test-logs.json`. */
export interface TestLogEntry {
  readonly id: string;
  readonly at: string;
  readonly testType: TestLogType;
  readonly accountId: string | null;
  readonly proxyId: string | null;
  readonly route: TestLogRoute;
  readonly classification: TestLogClassification;
  readonly durationMs: number;
  readonly message: string;
  readonly guidance: string | null;
}

/** Input payload accepted by {@link TestLogStore.append}. */
export interface AppendTestLogInput {
  readonly at?: string;
  readonly testType: TestLogType;
  readonly accountId?: string | null;
  readonly proxyId?: string | null;
  readonly route: TestLogRoute;
  readonly classification: TestLogClassification;
  readonly durationMs: number;
  readonly message: string;
  readonly guidance?: string | null;
}

/** Optional query filters accepted by {@link TestLogStore.list}. */
export interface TestLogFilter {
  readonly testType?: TestLogType;
  readonly classification?: TestLogClassification;
  readonly accountId?: string;
  readonly proxyId?: string;
  readonly limit?: number;
}

/** Top-level JSON envelope persisted in `storage/test-logs.json`. */
export interface TestLogStoreDocument {
  readonly version: 1;
  readonly entries: TestLogEntry[];
}

/** Configuration options for constructing a {@link TestLogStore}. */
export interface TestLogStoreOptions {
  readonly filePath: string;
  readonly clock?: Clock;
  readonly redactor?: SecretRedactor;
  readonly maxEntries?: number;
}

function createEmptyDocument(): TestLogStoreDocument {
  return {
    version: 1,
    entries: [],
  };
}

function generateUniqueTestLogId(existingIds: ReadonlySet<string>): string {
  let candidate = `tlog_${crypto.randomBytes(TEST_LOG_ID_BYTES).toString('hex')}`;
  while (existingIds.has(candidate)) {
    candidate = `tlog_${crypto.randomBytes(TEST_LOG_ID_BYTES).toString('hex')}`;
  }
  return candidate;
}

function normalizeDurationMs(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return 0;
  }
  return Math.round(durationMs);
}

/**
 * Atomic, bounded, secret-redacting persistence store for diagnostic test logs
 * (`storage/test-logs.json`). Shared across proxy connectivity tests and upstream
 * cookie/video diagnostics.
 */
export class TestLogStore {
  private readonly store: JsonStore<TestLogStoreDocument>;
  private readonly clock: Clock;
  private readonly redactor: SecretRedactor;
  private readonly maxEntries: number;

  constructor(options: TestLogStoreOptions) {
    const maxEntries = options.maxEntries ?? DEFAULT_TEST_LOG_MAX_ENTRIES;
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new Error(`maxEntries must be a positive integer, got ${maxEntries}`);
    }

    this.store = new JsonStore<TestLogStoreDocument>({
      filePath: options.filePath,
      defaultValue: createEmptyDocument,
    });
    this.clock = options.clock ?? (() => new Date());
    this.redactor = options.redactor ?? new SecretRedactor();
    this.maxEntries = maxEntries;
  }

  /**
   * Ensures `storage/test-logs.json` exists on disk (auto-initializing an empty document if missing).
   */
  async initialize(): Promise<void> {
    await this.store.read();
  }

  /**
   * Scrubs `message` and `guidance` via {@link SecretRedactor}, appends a new {@link TestLogEntry}
   * atomically while enforcing bounded FIFO retention, and returns the persisted entry.
   */
  async append(input: AppendTestLogInput): Promise<TestLogEntry> {
    const redactedMessage = this.redactor.redactString(input.message);
    const rawGuidance = input.guidance ?? null;
    const redactedGuidance =
      rawGuidance !== null ? this.redactor.redactString(rawGuidance) : null;
    const durationMs = normalizeDurationMs(input.durationMs);

    return this.store.mutate((doc) => {
      const existingIds = new Set(doc.entries.map((entry) => entry.id));
      const entry: TestLogEntry = {
        id: generateUniqueTestLogId(existingIds),
        at: input.at ?? this.clock().toISOString(),
        testType: input.testType,
        accountId: input.accountId ?? null,
        proxyId: input.proxyId ?? null,
        route: input.route,
        classification: input.classification,
        durationMs,
        message: redactedMessage,
        guidance: redactedGuidance,
      };

      const combined = [...doc.entries, entry];
      const bounded =
        combined.length > this.maxEntries
          ? combined.slice(combined.length - this.maxEntries)
          : combined;

      return {
        nextState: {
          version: 1,
          entries: bounded,
        },
        result: structuredClone(entry),
      };
    });
  }

  /**
   * Lists persisted test-log entries ordered newest-first with optional filtering by
   * `testType`, `classification`, `accountId`, `proxyId`, and `limit`.
   */
  async list(filter?: TestLogFilter): Promise<TestLogEntry[]> {
    const doc = await this.store.read();
    const results: TestLogEntry[] = [];
    const limit = filter?.limit;

    if (limit !== undefined && limit <= 0) {
      return [];
    }

    for (let index = doc.entries.length - 1; index >= 0; index -= 1) {
      const entry = doc.entries[index];
      if (entry === undefined) {
        continue;
      }
      if (filter?.testType !== undefined && entry.testType !== filter.testType) {
        continue;
      }
      if (
        filter?.classification !== undefined &&
        entry.classification !== filter.classification
      ) {
        continue;
      }
      if (filter?.accountId !== undefined && entry.accountId !== filter.accountId) {
        continue;
      }
      if (filter?.proxyId !== undefined && entry.proxyId !== filter.proxyId) {
        continue;
      }
      results.push(structuredClone(entry));
      if (limit !== undefined && results.length >= limit) {
        break;
      }
    }

    return results;
  }
}
