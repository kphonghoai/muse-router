import crypto from 'node:crypto';
import fs from 'node:fs/promises';

import { SecretRedactor } from '../logger.ts';
import type { Clock } from '../pool/account-pool.ts';
import type { VideoJobRecord } from './job-store.ts';
import { JsonStore, type JsonStoreFs } from './json-store.ts';

/** Default maximum number of detailed telemetry events retained in `storage/telemetry.json`. */
export const DEFAULT_TELEMETRY_MAX_EVENTS = 2000;

const TELEMETRY_EVENT_ID_BYTES = 8;

/** Supported job categories tracked by station telemetry. */
export type TelemetryJobType = 'video' | 'image' | 'nano-banana' | 'chat';

/** Terminal status recorded on a telemetry event. */
export type TelemetryEventStatus = 'completed' | 'failed';

/** Provenance of byte measurements attached to a job/event. */
export type TelemetryBytesSource = 'measured' | 'estimated';

/** Detailed access/job telemetry event persisted in `storage/telemetry.json`. */
export interface TelemetryEventRecord {
  readonly id: string;
  readonly jobId: string;
  readonly jobType: TelemetryJobType;
  readonly model: string;
  readonly accountId: string | null;
  readonly accountLabel: string | null;
  readonly caller: string | null;
  readonly route: string | null;
  readonly status: TelemetryEventStatus;
  readonly durationMs: number;
  readonly bytes: number;
  readonly bytesSource: TelemetryBytesSource;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly completedAt: string;
}

/** Aggregated telemetry rollup bucket used for archived daily and lifetime summaries. */
export interface TelemetryAggregateBucket {
  readonly totalJobs: number;
  readonly successJobs: number;
  readonly failedJobs: number;
  readonly cancelledJobs: number;
  readonly videoCount: number;
  readonly videoCompleted: number;
  readonly videoFailed: number;
  readonly imageCount: number;
  readonly nanoBananaCount: number;
  readonly chatCount: number;
  readonly bytesTransferred: number;
}

/** Input payload accepted by {@link TelemetryStore.recordEvent}. */
export interface RecordTelemetryEventInput {
  readonly jobId?: string;
  readonly jobType: TelemetryJobType;
  readonly model: string;
  readonly accountId?: string | null;
  readonly accountLabel?: string | null;
  readonly caller?: string | null;
  readonly route?: string | null;
  readonly status: TelemetryEventStatus;
  readonly durationMs: number;
  readonly bytes: number;
  readonly bytesSource?: TelemetryBytesSource;
  readonly errorCode?: string | null;
  readonly createdAt?: string;
  readonly completedAt?: string;
}

/** Persisted JSON schema for `storage/telemetry.json`. */
export interface TelemetryStoreDocument {
  readonly version: 1;
  readonly archivedAllTime: TelemetryAggregateBucket;
  readonly archivedDaily: Record<string, TelemetryAggregateBucket>;
  readonly events: TelemetryEventRecord[];
}

/** Construction options accepted by {@link TelemetryStore}. */
export interface TelemetryStoreOptions {
  readonly filePath: string;
  readonly maxEvents?: number;
  readonly clock?: Clock;
  readonly redactor?: SecretRedactor;
  readonly fsOps?: JsonStoreFs;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly renameMaxAttempts?: number;
  readonly renameBaseDelayMs?: number;
}

/** Returns an empty zeroed {@link TelemetryAggregateBucket}. */
export function createEmptyAggregateBucket(): TelemetryAggregateBucket {
  return {
    totalJobs: 0,
    successJobs: 0,
    failedJobs: 0,
    cancelledJobs: 0,
    videoCount: 0,
    videoCompleted: 0,
    videoFailed: 0,
    imageCount: 0,
    nanoBananaCount: 0,
    chatCount: 0,
    bytesTransferred: 0,
  };
}

function createEmptyDocument(): TelemetryStoreDocument {
  return {
    version: 1,
    archivedAllTime: createEmptyAggregateBucket(),
    archivedDaily: {},
    events: [],
  };
}

function normalizeNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value);
}

function sanitizeOptionalText(
  value: string | null | undefined,
  redactor: SecretRedactor,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return redactor.redactString(trimmed).slice(0, 160);
}

function generateUniqueEventId(existingIds: ReadonlySet<string>): string {
  let candidate = `tel_${crypto.randomBytes(TELEMETRY_EVENT_ID_BYTES).toString('hex')}`;
  while (existingIds.has(candidate)) {
    candidate = `tel_${crypto.randomBytes(TELEMETRY_EVENT_ID_BYTES).toString('hex')}`;
  }
  return candidate;
}

function utcDayKey(isoString: string): string {
  const parsed = Date.parse(isoString);
  if (!Number.isFinite(parsed)) {
    return '1970-01-01';
  }
  return new Date(parsed).toISOString().slice(0, 10);
}

function addEventToBucket(
  bucket: TelemetryAggregateBucket,
  event: TelemetryEventRecord,
): TelemetryAggregateBucket {
  const isVideo = event.jobType === 'video';
  const isSuccess = event.status === 'completed';
  return {
    totalJobs: bucket.totalJobs + 1,
    successJobs: bucket.successJobs + (isSuccess ? 1 : 0),
    failedJobs: bucket.failedJobs + (isSuccess ? 0 : 1),
    cancelledJobs: bucket.cancelledJobs,
    videoCount: bucket.videoCount + (isVideo ? 1 : 0),
    videoCompleted: bucket.videoCompleted + (isVideo && isSuccess ? 1 : 0),
    videoFailed: bucket.videoFailed + (isVideo && !isSuccess ? 1 : 0),
    imageCount: bucket.imageCount + (event.jobType === 'image' ? 1 : 0),
    nanoBananaCount: bucket.nanoBananaCount + (event.jobType === 'nano-banana' ? 1 : 0),
    chatCount: bucket.chatCount + (event.jobType === 'chat' ? 1 : 0),
    bytesTransferred: bucket.bytesTransferred + normalizeNonNegativeInt(event.bytes),
  };
}

function addJobToBucket(
  bucket: TelemetryAggregateBucket,
  job: VideoJobRecord,
): TelemetryAggregateBucket {
  const isSuccess = job.status === 'completed';
  const isFailed = job.status === 'failed';
  const isCancelled = job.status === 'cancelled';
  const jobBytes = typeof job.bytes === 'number' ? normalizeNonNegativeInt(job.bytes) : 0;
  return {
    totalJobs: bucket.totalJobs + 1,
    successJobs: bucket.successJobs + (isSuccess ? 1 : 0),
    failedJobs: bucket.failedJobs + (isFailed ? 1 : 0),
    cancelledJobs: bucket.cancelledJobs + (isCancelled ? 1 : 0),
    videoCount: bucket.videoCount + 1,
    videoCompleted: bucket.videoCompleted + (isSuccess ? 1 : 0),
    videoFailed: bucket.videoFailed + (isFailed ? 1 : 0),
    imageCount: bucket.imageCount,
    nanoBananaCount: bucket.nanoBananaCount,
    chatCount: bucket.chatCount,
    bytesTransferred: bucket.bytesTransferred + jobBytes,
  };
}

/** Merges two {@link TelemetryAggregateBucket} instances by summing all numeric counters. */
export function mergeAggregateBuckets(
  left: TelemetryAggregateBucket,
  right: TelemetryAggregateBucket,
): TelemetryAggregateBucket {
  return {
    totalJobs: left.totalJobs + right.totalJobs,
    successJobs: left.successJobs + right.successJobs,
    failedJobs: left.failedJobs + right.failedJobs,
    cancelledJobs: left.cancelledJobs + right.cancelledJobs,
    videoCount: left.videoCount + right.videoCount,
    videoCompleted: left.videoCompleted + right.videoCompleted,
    videoFailed: left.videoFailed + right.videoFailed,
    imageCount: left.imageCount + right.imageCount,
    nanoBananaCount: left.nanoBananaCount + right.nanoBananaCount,
    chatCount: left.chatCount + right.chatCount,
    bytesTransferred: left.bytesTransferred + right.bytesTransferred,
  };
}

/**
 * Atomic, bounded, secret-redacting persistence store (`storage/telemetry.json`)
 * for `/v1` request telemetry events and rolled-up historical daily buckets.
 */
export class TelemetryStore {
  private readonly store: JsonStore<TelemetryStoreDocument>;
  private readonly maxEvents: number;
  private readonly clock: Clock;
  private readonly redactor: SecretRedactor;

  constructor(options: TelemetryStoreOptions) {
    const maxEvents = options.maxEvents ?? DEFAULT_TELEMETRY_MAX_EVENTS;
    if (!Number.isInteger(maxEvents) || maxEvents <= 0) {
      throw new RangeError(`maxEvents must be a positive integer, got ${maxEvents}`);
    }
    this.store = new JsonStore<TelemetryStoreDocument>({
      filePath: options.filePath,
      defaultValue: createEmptyDocument,
      fsOps: options.fsOps,
      sleep: options.sleep,
      renameMaxAttempts: options.renameMaxAttempts,
      renameBaseDelayMs: options.renameBaseDelayMs,
    });
    this.maxEvents = maxEvents;
    this.clock = options.clock ?? (() => new Date());
    this.redactor = options.redactor ?? new SecretRedactor();
  }

  /** Ensures `storage/telemetry.json` is initialized on disk. */
  async initialize(): Promise<void> {
    await this.store.read();
  }

  /** Reads the full telemetry document snapshot. */
  async readDocument(): Promise<TelemetryStoreDocument> {
    const doc = await this.store.read();
    return structuredClone(doc);
  }

  /**
   * Reads `storage/telemetry.json` only if it already exists on disk, returning an empty
   * document without creating the file on fresh boots.
   */
  async readExisting(): Promise<TelemetryStoreDocument> {
    try {
      await fs.access(this.store.filePath);
    } catch {
      return createEmptyDocument();
    }
    return this.readDocument();
  }

  /**
   * Appends a single redacted telemetry event, evicting oldest events into
   * `archivedDaily` + `archivedAllTime` when `events.length` exceeds `maxEvents`.
   */
  async recordEvent(input: RecordTelemetryEventInput): Promise<TelemetryEventRecord> {
    return this.store.mutate((doc) => {
      const existingIds = new Set(doc.events.map((item) => item.id));
      const id = generateUniqueEventId(existingIds);
      const nowIso = this.clock().toISOString();
      const createdAt = input.createdAt ?? nowIso;
      const completedAt = input.completedAt ?? nowIso;

      const event: TelemetryEventRecord = {
        id,
        jobId: sanitizeOptionalText(input.jobId, this.redactor) ?? id,
        jobType: input.jobType,
        model: sanitizeOptionalText(input.model, this.redactor) ?? input.jobType,
        accountId: sanitizeOptionalText(input.accountId, this.redactor),
        accountLabel: sanitizeOptionalText(input.accountLabel, this.redactor),
        caller: sanitizeOptionalText(input.caller, this.redactor),
        route: sanitizeOptionalText(input.route, this.redactor),
        status: input.status,
        durationMs: normalizeNonNegativeInt(input.durationMs),
        bytes: normalizeNonNegativeInt(input.bytes),
        bytesSource: input.bytesSource ?? 'measured',
        errorCode: sanitizeOptionalText(input.errorCode, this.redactor),
        createdAt,
        completedAt,
      };

      const combined = [...doc.events, event];
      let nextArchivedAllTime = doc.archivedAllTime;
      const nextArchivedDaily: Record<string, TelemetryAggregateBucket> = {
        ...doc.archivedDaily,
      };

      let retained = combined;
      if (combined.length > this.maxEvents) {
        const overflowCount = combined.length - this.maxEvents;
        const evicted = combined.slice(0, overflowCount);
        retained = combined.slice(overflowCount);
        for (const item of evicted) {
          nextArchivedAllTime = addEventToBucket(nextArchivedAllTime, item);
          const day = utcDayKey(item.createdAt);
          const prevDayBucket = nextArchivedDaily[day] ?? createEmptyAggregateBucket();
          nextArchivedDaily[day] = addEventToBucket(prevDayBucket, item);
        }
      }

      return {
        nextState: {
          version: 1,
          archivedAllTime: nextArchivedAllTime,
          archivedDaily: nextArchivedDaily,
          events: retained,
        },
        result: structuredClone(event),
      };
    });
  }

  /**
   * Folds rotated video jobs evicted from `storage/jobs.json` into `archivedDaily` and
   * `archivedAllTime` so long-range statistics remain exact after `jobs.json` rotation.
   */
  async foldRotatedJobs(rotatedJobs: readonly VideoJobRecord[]): Promise<void> {
    if (rotatedJobs.length === 0) {
      return;
    }

    await this.store.mutate((doc) => {
      let nextArchivedAllTime = doc.archivedAllTime;
      const nextArchivedDaily: Record<string, TelemetryAggregateBucket> = {
        ...doc.archivedDaily,
      };

      for (const job of rotatedJobs) {
        nextArchivedAllTime = addJobToBucket(nextArchivedAllTime, job);
        const day = utcDayKey(job.createdAt);
        const prevDayBucket = nextArchivedDaily[day] ?? createEmptyAggregateBucket();
        nextArchivedDaily[day] = addJobToBucket(prevDayBucket, job);
      }

      return {
        nextState: {
          version: 1,
          archivedAllTime: nextArchivedAllTime,
          archivedDaily: nextArchivedDaily,
          events: doc.events,
        },
        result: undefined,
      };
    });
  }
}
