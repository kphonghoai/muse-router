import type { AccountPool } from '../pool/account-pool.ts';
import type { EgressRouter } from '../proxy/egress-router.ts';
import type { JobStore, VideoJobRecord } from '../storage/job-store.ts';
import type { MediaStore } from '../storage/media-store.ts';
import {
  type TelemetryAggregateBucket,
  type TelemetryBytesSource,
  type TelemetryEventRecord,
  type TelemetryJobType,
  type TelemetryStore,
  createEmptyAggregateBucket,
  mergeAggregateBuckets,
} from '../storage/telemetry-store.ts';

/** Supported time-range filter keys for station telemetry queries. */
export type TelemetryTimeRange = 'today' | '24h' | '7d' | '30d' | 'all';

/** Single bucket inside the live rolling throughput time-series. */
export interface TelemetryThroughputBucket {
  readonly ts: string;
  readonly label: string;
  readonly jobs: number;
  readonly ok: number;
  readonly failed: number;
  readonly bytes: number;
}

/** Live rolling throughput summary and time-series buckets. */
export interface TelemetryThroughputSummary {
  readonly windowSeconds: number;
  readonly bucketSeconds: number;
  readonly buckets: TelemetryThroughputBucket[];
  readonly currentJobsPerMin: number;
  readonly currentBytesPerSec: number;
  readonly activeJobs: number;
}

/** Aggregated telemetry overview counters for a selected time range. */
export interface TelemetryOverviewSummary {
  readonly totalJobs: number;
  readonly successJobs: number;
  readonly failedJobs: number;
  readonly cancelledJobs: number;
  readonly activeJobs: number;
  readonly successRate: number;
  readonly videoCount: number;
  readonly videoCompleted: number;
  readonly videoFailed: number;
  readonly imageCount: number;
  readonly nanoBananaCount: number;
  readonly chatCount: number;
  readonly bytesTransferred: number;
  readonly bytesMethod: string;
}

/** Unified secret-free access/job log row combining `/v1` events and persisted video jobs. */
export interface TelemetryAccessLogEntry {
  readonly id: string;
  readonly jobId: string;
  readonly jobType: TelemetryJobType;
  readonly model: string;
  readonly accountId: string | null;
  readonly accountLabel: string | null;
  readonly caller: string | null;
  readonly route: string | null;
  readonly status: 'queued' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
  readonly durationMs: number | null;
  readonly bytes: number;
  readonly bytesSource: TelemetryBytesSource;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

/** Complete JSON response returned by `GET /admin/api/telemetry`. */
export interface TelemetrySnapshotResponse {
  readonly range: TelemetryTimeRange;
  readonly generatedAt: string;
  readonly summary: TelemetryOverviewSummary;
  readonly throughput: TelemetryThroughputSummary;
  readonly events: TelemetryAccessLogEntry[];
  readonly totalEvents: number;
}

/** Construction options accepted by {@link TelemetryService}. */
export interface TelemetryServiceOptions {
  readonly telemetryStore: TelemetryStore;
  readonly jobStore: JobStore;
  readonly mediaStore: MediaStore;
  readonly accountPool: AccountPool;
  readonly egressRouter: EgressRouter;
  readonly clock?: () => Date;
}

const THROUGHPUT_WINDOW_SECONDS = 120;
const THROUGHPUT_BUCKET_SECONDS = 5;
const THROUGHPUT_BUCKET_COUNT = THROUGHPUT_WINDOW_SECONDS / THROUGHPUT_BUCKET_SECONDS;
const DEFAULT_ACCESS_LOG_LIMIT = 50;
const MAX_ACCESS_LOG_LIMIT = 200;

const BYTES_METHOD_DESCRIPTION =
  'Đo thật từ kích thước tệp media (storage/media) và payload HTTP /v1; các job cũ không có file cục bộ tính 0 B';

function parseIsoMs(iso: string | null | undefined): number | null {
  if (iso === null || iso === undefined) {
    return null;
  }
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function computeWindowStartMs(
  range: TelemetryTimeRange,
  nowMs: number,
  tzOffsetMinutes?: number,
): number | null {
  if (range === 'all') {
    return null;
  }
  if (range === '24h') {
    return nowMs - 24 * 60 * 60 * 1000;
  }
  if (range === '7d') {
    return nowMs - 7 * 24 * 60 * 60 * 1000;
  }
  if (range === '30d') {
    return nowMs - 30 * 24 * 60 * 60 * 1000;
  }
  if (tzOffsetMinutes !== undefined && Number.isFinite(tzOffsetMinutes)) {
    const offsetMs = Math.trunc(tzOffsetMinutes) * 60 * 1000;
    const shifted = new Date(nowMs - offsetMs);
    shifted.setUTCHours(0, 0, 0, 0);
    return shifted.getTime() + offsetMs;
  }
  const localMidnight = new Date(nowMs);
  localMidnight.setHours(0, 0, 0, 0);
  return localMidnight.getTime();
}

function formatUtcBucketLabel(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function computeJobDurationMs(job: VideoJobRecord): number | null {
  const start = parseIsoMs(job.createdAt);
  const end = parseIsoMs(job.completedAt ?? job.updatedAt);
  if (start === null || end === null || end < start) {
    return null;
  }
  return Math.round(end - start);
}

/**
 * Coordinates real-time telemetry aggregation across {@link TelemetryStore}, {@link JobStore},
 * {@link MediaStore}, {@link AccountPool}, and {@link EgressRouter}.
 */
export class TelemetryService {
  private readonly telemetryStore: TelemetryStore;
  private readonly jobStore: JobStore;
  private readonly mediaStore: MediaStore;
  private readonly accountPool: AccountPool;
  private readonly egressRouter: EgressRouter;
  private readonly clock: () => Date;
  private readonly mediaByteCache = new Map<string, number>();

  constructor(options: TelemetryServiceOptions) {
    this.telemetryStore = options.telemetryStore;
    this.jobStore = options.jobStore;
    this.mediaStore = options.mediaStore;
    this.accountPool = options.accountPool;
    this.egressRouter = options.egressRouter;
    this.clock = options.clock ?? (() => new Date());
  }

  /**
   * Resolves actual byte size for a video job output from stored `bytes` or `storage/media/`
   * file size on disk (cached in memory for immutable media filenames).
   */
  async resolveVideoJobBytes(job: VideoJobRecord): Promise<number> {
    if (typeof job.bytes === 'number' && Number.isFinite(job.bytes) && job.bytes >= 0) {
      return Math.round(job.bytes);
    }
    const candidates: string[] = [];
    if (job.output?.videoUrl !== undefined) {
      candidates.push(job.output.videoUrl);
    }
    if (job.output?.urls !== undefined) {
      for (const u of job.output.urls) {
        if (!candidates.includes(u)) {
          candidates.push(u);
        }
      }
    }

    let totalBytes = 0;
    for (const candidateUrl of candidates) {
      const filename = this.mediaStore.resolveFilenameFromUrl(candidateUrl);
      if (filename === null) {
        continue;
      }
      const cached = this.mediaByteCache.get(filename);
      if (cached !== undefined) {
        totalBytes += cached;
        continue;
      }
      const statSize = await this.mediaStore.statFileBytes(filename);
      if (statSize !== null) {
        this.mediaByteCache.set(filename, statSize);
        totalBytes += statSize;
      }
    }
    return totalBytes;
  }

  /**
   * Enriches rotated terminal video jobs with measured local media bytes before folding
   * them into {@link TelemetryStore} archived buckets.
   */
  async handleRotatedJobs(rotatedJobs: readonly VideoJobRecord[]): Promise<void> {
    if (rotatedJobs.length === 0) {
      return;
    }
    const enriched: VideoJobRecord[] = [];
    for (const job of rotatedJobs) {
      const bytes = await this.resolveVideoJobBytes(job);
      enriched.push(bytes > 0 ? { ...job, bytes } : job);
    }
    await this.telemetryStore.foldRotatedJobs(enriched);
  }

  /** Builds a filtered telemetry snapshot, live throughput chart series, and access/job log. */
  async getSnapshot(options: {
    readonly range?: TelemetryTimeRange;
    readonly tzOffsetMinutes?: number;
    readonly limit?: number;
  } = {}): Promise<TelemetrySnapshotResponse> {
    const range: TelemetryTimeRange = options.range ?? '24h';
    const limit = Math.max(
      1,
      Math.min(MAX_ACCESS_LOG_LIMIT, options.limit ?? DEFAULT_ACCESS_LOG_LIMIT),
    );
    const nowDate = this.clock();
    const nowMs = nowDate.getTime();
    const windowStartMs = computeWindowStartMs(range, nowMs, options.tzOffsetMinutes);

    const [telemetryDoc, jobs, accounts] = await Promise.all([
      this.telemetryStore.readExisting(),
      this.jobStore.listExisting(),
      this.accountPool.listAccounts(),
    ]);

    const accountMap = new Map<string, { readonly label: string; readonly route: string }>();
    for (const account of accounts) {
      const resolved = this.egressRouter.resolveRoute(account);
      accountMap.set(account.id, {
        label: account.label,
        route: resolved.proxyId,
      });
    }

    const jobBytes = await Promise.all(jobs.map((job) => this.resolveVideoJobBytes(job)));
    const unifiedJobs: TelemetryAccessLogEntry[] = jobs.map((job, idx) => {
      const liveAccount = accountMap.get(job.accountId);
      const resolvedLabel =
        liveAccount !== undefined && liveAccount.label.trim().length > 0
          ? liveAccount.label
          : (job.accountLabelSnapshot ?? null);
      const resolvedRoute = job.route ?? liveAccount?.route ?? null;
      return {
        id: job.jobId,
        jobId: job.jobId,
        jobType: 'video',
        model: job.model,
        accountId: job.accountId,
        accountLabel: resolvedLabel,
        caller: job.caller ?? null,
        route: resolvedRoute,
        status: job.status,
        durationMs: computeJobDurationMs(job),
        bytes: jobBytes[idx] ?? 0,
        bytesSource: 'measured',
        errorCode: job.error?.code ?? null,
        createdAt: job.createdAt,
        completedAt: job.completedAt,
      };
    });

    const unifiedEvents: TelemetryAccessLogEntry[] = telemetryDoc.events.map((ev) => ({
      id: ev.id,
      jobId: ev.jobId,
      jobType: ev.jobType,
      model: ev.model,
      accountId: ev.accountId,
      accountLabel: ev.accountLabel,
      caller: ev.caller,
      route: ev.route,
      status: ev.status,
      durationMs: ev.durationMs,
      bytes: ev.bytes,
      bytesSource: ev.bytesSource,
      errorCode: ev.errorCode,
      createdAt: ev.createdAt,
      completedAt: ev.completedAt,
    }));

    const allUnified = [...unifiedJobs, ...unifiedEvents];
    const filteredUnified = allUnified.filter((entry) => {
      if (windowStartMs === null) {
        return true;
      }
      const ts = parseIsoMs(entry.createdAt);
      return ts !== null && ts >= windowStartMs;
    });

    let archivedBucket: TelemetryAggregateBucket = createEmptyAggregateBucket();
    if (windowStartMs === null) {
      archivedBucket = telemetryDoc.archivedAllTime;
    } else {
      const startDayKey = new Date(windowStartMs).toISOString().slice(0, 10);
      for (const [dayKey, dayBucket] of Object.entries(telemetryDoc.archivedDaily)) {
        if (dayKey >= startDayKey) {
          archivedBucket = mergeAggregateBuckets(archivedBucket, dayBucket);
        }
      }
    }

    let totalJobs = archivedBucket.totalJobs;
    let successJobs = archivedBucket.successJobs;
    let failedJobs = archivedBucket.failedJobs;
    let cancelledJobs = archivedBucket.cancelledJobs;
    let activeJobs = 0;
    let videoCount = archivedBucket.videoCount;
    let videoCompleted = archivedBucket.videoCompleted;
    let videoFailed = archivedBucket.videoFailed;
    let imageCount = archivedBucket.imageCount;
    let nanoBananaCount = archivedBucket.nanoBananaCount;
    let chatCount = archivedBucket.chatCount;
    let bytesTransferred = archivedBucket.bytesTransferred;

    for (const item of filteredUnified) {
      totalJobs += 1;
      bytesTransferred += item.bytes;
      if (item.status === 'completed') {
        successJobs += 1;
      } else if (item.status === 'failed') {
        failedJobs += 1;
      } else if (item.status === 'cancelled') {
        cancelledJobs += 1;
      } else {
        activeJobs += 1;
      }

      if (item.jobType === 'video') {
        videoCount += 1;
        if (item.status === 'completed') {
          videoCompleted += 1;
        } else if (item.status === 'failed') {
          videoFailed += 1;
        }
      } else if (item.jobType === 'image') {
        imageCount += 1;
      } else if (item.jobType === 'nano-banana') {
        nanoBananaCount += 1;
      } else {
        chatCount += 1;
      }
    }

    const terminalTotal = successJobs + failedJobs;
    const successRate =
      terminalTotal > 0 ? Math.round((successJobs / terminalTotal) * 1000) / 10 : 0;

    const throughput = this.buildThroughput(allUnified, nowMs);

    const sortedEvents = filteredUnified.slice().sort((left, right) => {
      const rightMs = parseIsoMs(right.completedAt ?? right.createdAt) ?? 0;
      const leftMs = parseIsoMs(left.completedAt ?? left.createdAt) ?? 0;
      return rightMs - leftMs;
    });

    return {
      range,
      generatedAt: nowDate.toISOString(),
      summary: {
        totalJobs,
        successJobs,
        failedJobs,
        cancelledJobs,
        activeJobs,
        successRate,
        videoCount,
        videoCompleted,
        videoFailed,
        imageCount,
        nanoBananaCount,
        chatCount,
        bytesTransferred,
        bytesMethod: BYTES_METHOD_DESCRIPTION,
      },
      throughput,
      events: sortedEvents.slice(0, limit),
      totalEvents: sortedEvents.length,
    };
  }

  private buildThroughput(
    entries: readonly TelemetryAccessLogEntry[],
    nowMs: number,
  ): TelemetryThroughputSummary {
    const bucketMs = THROUGHPUT_BUCKET_SECONDS * 1000;
    const alignedEndMs = Math.floor(nowMs / bucketMs) * bucketMs + bucketMs;
    const windowStartMs = alignedEndMs - THROUGHPUT_BUCKET_COUNT * bucketMs;

    const buckets: Array<{
      readonly ts: string;
      readonly label: string;
      jobs: number;
      ok: number;
      failed: number;
      bytes: number;
    }> = [];

    for (let i = 0; i < THROUGHPUT_BUCKET_COUNT; i += 1) {
      const start = windowStartMs + i * bucketMs;
      buckets.push({
        ts: new Date(start).toISOString(),
        label: formatUtcBucketLabel(start),
        jobs: 0,
        ok: 0,
        failed: 0,
        bytes: 0,
      });
    }

    let windowJobs = 0;
    let windowBytes = 0;
    let activeJobs = 0;

    for (const entry of entries) {
      if (entry.status === 'queued' || entry.status === 'in_progress') {
        activeJobs += 1;
      }
      const eventMs = parseIsoMs(entry.completedAt ?? entry.createdAt);
      if (eventMs === null || eventMs < windowStartMs || eventMs >= alignedEndMs) {
        continue;
      }
      const bucketIdx = Math.min(
        THROUGHPUT_BUCKET_COUNT - 1,
        Math.max(0, Math.floor((eventMs - windowStartMs) / bucketMs)),
      );
      const bucket = buckets[bucketIdx];
      if (bucket === undefined) {
        continue;
      }
      bucket.jobs += 1;
      bucket.bytes += entry.bytes;
      if (entry.status === 'completed') {
        bucket.ok += 1;
      } else if (entry.status === 'failed') {
        bucket.failed += 1;
      }
      windowJobs += 1;
      windowBytes += entry.bytes;
    }

    const currentJobsPerMin =
      Math.round((windowJobs / (THROUGHPUT_WINDOW_SECONDS / 60)) * 10) / 10;
    const currentBytesPerSec = Math.round(windowBytes / THROUGHPUT_WINDOW_SECONDS);

    return {
      windowSeconds: THROUGHPUT_WINDOW_SECONDS,
      bucketSeconds: THROUGHPUT_BUCKET_SECONDS,
      buckets: buckets.map((b) => ({
        ts: b.ts,
        label: b.label,
        jobs: b.jobs,
        ok: b.ok,
        failed: b.failed,
        bytes: b.bytes,
      })),
      currentJobsPerMin,
      currentBytesPerSec,
      activeJobs,
    };
  }
}
