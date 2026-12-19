import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { StationErrorCode } from '../errors/station-error.ts';
import { SecretRedactor } from '../logger.ts';
import type { Clock } from '../pool/account-pool.ts';
import type { UpstreamVideoJobStatus } from '../upstream/upstream-client.ts';
import { JsonStore, type JsonStoreFs } from './json-store.ts';

const JOB_ID_BYTES = 8;

/** Default maximum number of active/recent video job records retained in `storage/jobs.json`. */
export const DEFAULT_JOB_MAX_RECORDS = 500;

/** Non-secret media output references persisted for a completed `muse-video` job. */
export interface VideoJobOutput {
  readonly videoUrl?: string;
  readonly fileRef?: string;
  readonly urls?: readonly string[];
}

/** Classified, pre-redacted error persisted on a failed `muse-video` job. */
export interface VideoJobError {
  readonly code: StationErrorCode;
  readonly message: string;
}

/** Persisted video job record stored in `storage/jobs.json`. */
export interface VideoJobRecord {
  readonly jobId: string;
  readonly upstreamJobId: string;
  readonly accountId: string;
  readonly accountLabelSnapshot?: string | null;
  readonly caller?: string | null;
  readonly route?: string | null;
  readonly bytes?: number | null;
  readonly model: string;
  readonly status: UpstreamVideoJobStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly output: VideoJobOutput | null;
  readonly error: VideoJobError | null;
}

/** Top-level JSON envelope persisted in `storage/jobs.json`. */
export interface JobsStoreDocument {
  readonly version: 1;
  readonly jobs: VideoJobRecord[];
}

/** Input payload accepted by {@link JobStore.create}. */
export interface CreateVideoJobRecordInput {
  readonly jobId?: string;
  readonly upstreamJobId: string;
  readonly accountId: string;
  readonly accountLabelSnapshot?: string | null;
  readonly caller?: string | null;
  readonly route?: string | null;
  readonly bytes?: number | null;
  readonly model: string;
  readonly status: UpstreamVideoJobStatus;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly completedAt?: string | null;
  readonly output?: VideoJobOutput | null;
  readonly error?: VideoJobError | null;
}

/** Patch payload accepted by {@link JobStore.update}. */
export interface UpdateVideoJobRecordInput {
  readonly status?: UpstreamVideoJobStatus;
  readonly updatedAt?: string;
  readonly completedAt?: string | null;
  readonly output?: VideoJobOutput | null;
  readonly error?: VideoJobError | null;
  readonly accountLabelSnapshot?: string | null;
  readonly caller?: string | null;
  readonly route?: string | null;
  readonly bytes?: number | null;
}

/** Configuration options for constructing a {@link JobStore}. */
export interface JobStoreOptions {
  readonly filePath: string;
  readonly maxJobs?: number;
  readonly archiveFilePath?: string;
  readonly onJobsRotated?: (rotatedJobs: readonly VideoJobRecord[]) => Promise<void> | void;
  readonly clock?: Clock;
  readonly redactor?: SecretRedactor;
  readonly fsOps?: JsonStoreFs;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly renameMaxAttempts?: number;
  readonly renameBaseDelayMs?: number;
}

/** Returns `true` when `status` is a terminal video job state (`completed`, `failed`, or `cancelled`). */
export function isTerminalVideoJobStatus(status: UpstreamVideoJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function createEmptyDocument(): JobsStoreDocument {
  return {
    version: 1,
    jobs: [],
  };
}

function generateUniqueJobId(existingIds: ReadonlySet<string>): string {
  let candidate = `vid_${crypto.randomBytes(JOB_ID_BYTES).toString('hex')}`;
  while (existingIds.has(candidate)) {
    candidate = `vid_${crypto.randomBytes(JOB_ID_BYTES).toString('hex')}`;
  }
  return candidate;
}

function cloneOutput(output: VideoJobOutput | null | undefined): VideoJobOutput | null {
  if (output === null || output === undefined) {
    return null;
  }
  return {
    ...(output.videoUrl !== undefined ? { videoUrl: output.videoUrl } : {}),
    ...(output.fileRef !== undefined ? { fileRef: output.fileRef } : {}),
    ...(output.urls !== undefined ? { urls: [...output.urls] } : {}),
  };
}

function redactJobError(
  error: VideoJobError | null | undefined,
  redactor: SecretRedactor,
): VideoJobError | null {
  if (error === null || error === undefined) {
    return null;
  }
  return {
    code: error.code,
    message: redactor.redactString(error.message),
  };
}

function sanitizeOptionalAttribution(
  value: string | null | undefined,
  redactor: SecretRedactor,
): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return redactor.redactString(trimmed).slice(0, 160);
}

function normalizeOptionalBytes(value: number | null | undefined): number | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.round(value);
}

function rotateExcessTerminalJobs(
  jobs: readonly VideoJobRecord[],
  maxJobs: number,
): { readonly retained: VideoJobRecord[]; readonly rotated: VideoJobRecord[] } {
  if (jobs.length <= maxJobs) {
    return {
      retained: [...jobs],
      rotated: [],
    };
  }
  let overflow = jobs.length - maxJobs;
  const retained: VideoJobRecord[] = [];
  const rotated: VideoJobRecord[] = [];

  for (const job of jobs) {
    if (overflow > 0 && isTerminalVideoJobStatus(job.status)) {
      rotated.push(job);
      overflow -= 1;
    } else {
      retained.push(job);
    }
  }

  return { retained, rotated };
}

/**
 * Atomic, secret-redacting persistence store for asynchronous `muse-video` jobs
 * (`storage/jobs.json`), backed by {@link JsonStore} with bounded terminal-job rotation.
 */
export class JobStore {
  private readonly store: JsonStore<JobsStoreDocument>;
  private readonly maxJobs: number;
  private readonly archiveFilePath: string | undefined;
  private readonly onJobsRotated: ((rotatedJobs: readonly VideoJobRecord[]) => Promise<void> | void) | undefined;
  private readonly clock: Clock;
  private readonly redactor: SecretRedactor;

  constructor(options: JobStoreOptions) {
    const maxJobs = options.maxJobs ?? DEFAULT_JOB_MAX_RECORDS;
    if (!Number.isInteger(maxJobs) || maxJobs <= 0) {
      throw new RangeError(`maxJobs must be a positive integer, got ${maxJobs}`);
    }
    this.store = new JsonStore<JobsStoreDocument>({
      filePath: options.filePath,
      defaultValue: createEmptyDocument,
      fsOps: options.fsOps,
      sleep: options.sleep,
      renameMaxAttempts: options.renameMaxAttempts,
      renameBaseDelayMs: options.renameBaseDelayMs,
    });
    this.maxJobs = maxJobs;
    this.archiveFilePath = options.archiveFilePath;
    this.onJobsRotated = options.onJobsRotated;
    this.clock = options.clock ?? (() => new Date());
    this.redactor = options.redactor ?? new SecretRedactor();
  }

  /** Ensures `storage/jobs.json` exists on disk (auto-initializing an empty document if missing). */
  async initialize(): Promise<void> {
    await this.store.read();
  }

  /** Persists a new {@link VideoJobRecord} atomically after redacting any error message. */
  async create(input: CreateVideoJobRecordInput): Promise<VideoJobRecord> {
    const safeOutput = cloneOutput(input.output);
    const safeError = redactJobError(input.error, this.redactor);
    const safeLabelSnapshot = sanitizeOptionalAttribution(input.accountLabelSnapshot, this.redactor);
    const safeCaller = sanitizeOptionalAttribution(input.caller, this.redactor);
    const safeRoute = sanitizeOptionalAttribution(input.route, this.redactor);
    const safeBytes = normalizeOptionalBytes(input.bytes);

    const outcome = await this.store.mutate((doc) => {
      const existingIds = new Set(doc.jobs.map((job) => job.jobId));
      let jobId: string;
      if (input.jobId !== undefined) {
        const trimmed = input.jobId.trim();
        if (trimmed.length === 0) {
          throw new Error('jobId must be a non-empty string');
        }
        if (existingIds.has(trimmed)) {
          throw new Error(`Video job "${trimmed}" already exists`);
        }
        jobId = trimmed;
      } else {
        jobId = generateUniqueJobId(existingIds);
      }

      const nowIso = this.clock().toISOString();
      const createdAt = input.createdAt ?? nowIso;
      const updatedAt = input.updatedAt ?? createdAt;
      const completedAt =
        input.completedAt !== undefined
          ? input.completedAt
          : isTerminalVideoJobStatus(input.status)
            ? updatedAt
            : null;

      const record: VideoJobRecord = {
        jobId,
        upstreamJobId: input.upstreamJobId,
        accountId: input.accountId,
        ...(safeLabelSnapshot !== undefined ? { accountLabelSnapshot: safeLabelSnapshot } : {}),
        ...(safeCaller !== undefined ? { caller: safeCaller } : {}),
        ...(safeRoute !== undefined ? { route: safeRoute } : {}),
        ...(safeBytes !== undefined ? { bytes: safeBytes } : {}),
        model: input.model,
        status: input.status,
        createdAt,
        updatedAt,
        completedAt,
        output: safeOutput,
        error: safeError,
      };

      const { retained, rotated } = rotateExcessTerminalJobs(
        [...doc.jobs, record],
        this.maxJobs,
      );

      return {
        nextState: {
          version: 1,
          jobs: retained,
        },
        result: {
          record: structuredClone(record),
          rotated: structuredClone(rotated),
        },
      };
    });

    if (outcome.rotated.length > 0) {
      if (this.archiveFilePath !== undefined) {
        await fs.mkdir(path.dirname(this.archiveFilePath), { recursive: true });
        const lines = `${outcome.rotated.map((job) => JSON.stringify(job)).join('\n')}\n`;
        await fs.appendFile(this.archiveFilePath, lines, 'utf8');
      }
      if (this.onJobsRotated !== undefined) {
        await this.onJobsRotated(outcome.rotated);
      }
    }

    return outcome.record;
  }

  /** Looks up a persisted {@link VideoJobRecord} by `jobId`, or returns `null` when absent. */
  async get(jobId: string): Promise<VideoJobRecord | null> {
    const doc = await this.store.read();
    const found = doc.jobs.find((job) => job.jobId === jobId);
    return found !== undefined ? structuredClone(found) : null;
  }

  /** Looks up a persisted {@link VideoJobRecord} by `upstreamJobId`, or returns `null` when absent. */
  async findByUpstreamJobId(upstreamJobId: string): Promise<VideoJobRecord | null> {
    const doc = await this.store.read();
    const found = doc.jobs.find((job) => job.upstreamJobId === upstreamJobId);
    return found !== undefined ? structuredClone(found) : null;
  }

  /** Lists all persisted {@link VideoJobRecord} entries in stored order. */
  async list(): Promise<VideoJobRecord[]> {
    const doc = await this.store.read();
    return structuredClone(doc.jobs);
  }

  /**
   * Lists persisted {@link VideoJobRecord} entries only if `jobs.json` already exists on disk,
   * returning `[]` without creating the file on fresh boots.
   */
  async listExisting(): Promise<VideoJobRecord[]> {
    try {
      await fs.access(this.store.filePath);
    } catch {
      return [];
    }
    return this.list();
  }

  /**
   * Atomically updates a persisted {@link VideoJobRecord}, stamping `completedAt` on the first
   * transition into a terminal state and scrubbing any `error.message` via {@link SecretRedactor}.
   * Returns `null` without writing when `jobId` does not exist.
   */
  async update(jobId: string, patch: UpdateVideoJobRecordInput): Promise<VideoJobRecord | null> {
    const safeErrorPatch =
      patch.error !== undefined ? redactJobError(patch.error, this.redactor) : undefined;
    const safeOutputPatch = patch.output !== undefined ? cloneOutput(patch.output) : undefined;
    const safeLabelPatch = sanitizeOptionalAttribution(patch.accountLabelSnapshot, this.redactor);
    const safeCallerPatch = sanitizeOptionalAttribution(patch.caller, this.redactor);
    const safeRoutePatch = sanitizeOptionalAttribution(patch.route, this.redactor);
    const safeBytesPatch = normalizeOptionalBytes(patch.bytes);

    return this.store.mutate((doc) => {
      const targetIndex = doc.jobs.findIndex((job) => job.jobId === jobId);
      if (targetIndex === -1) {
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const existing = doc.jobs[targetIndex];
      if (existing === undefined) {
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const nextStatus = patch.status ?? existing.status;
      const nextUpdatedAt = patch.updatedAt ?? this.clock().toISOString();
      const nextCompletedAt =
        existing.completedAt !== null
          ? existing.completedAt
          : patch.completedAt !== undefined
            ? patch.completedAt
            : isTerminalVideoJobStatus(nextStatus)
              ? nextUpdatedAt
              : null;

      const updated: VideoJobRecord = {
        ...existing,
        ...(safeLabelPatch !== undefined ? { accountLabelSnapshot: safeLabelPatch } : {}),
        ...(safeCallerPatch !== undefined ? { caller: safeCallerPatch } : {}),
        ...(safeRoutePatch !== undefined ? { route: safeRoutePatch } : {}),
        ...(safeBytesPatch !== undefined ? { bytes: safeBytesPatch } : {}),
        status: nextStatus,
        updatedAt: nextUpdatedAt,
        completedAt: nextCompletedAt,
        output: safeOutputPatch !== undefined ? safeOutputPatch : existing.output,
        error: safeErrorPatch !== undefined ? safeErrorPatch : existing.error,
      };

      const nextJobs = doc.jobs.slice();
      nextJobs[targetIndex] = updated;

      return {
        nextState: {
          version: 1,
          jobs: nextJobs,
        },
        result: structuredClone(updated),
      };
    });
  }
}
