import { validationError } from '../../errors/station-error.ts';
import type { AccountPool } from '../../pool/account-pool.ts';
import type { JobStore, VideoJobRecord } from '../../storage/job-store.ts';
import type { UpstreamVideoJobStatus } from '../../upstream/upstream-client.ts';
import { sendJson } from '../http-utils.ts';
import type { TelemetryService, TelemetryTimeRange } from '../telemetry-service.ts';
import type { RouteRegistrar } from './account-routes.ts';

const VALID_JOB_STATUSES = new Set<string>([
  'queued',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
]);
const VALID_TELEMETRY_RANGES = new Set<string>(['today', '24h', '7d', '30d', 'all']);
const MAX_JOB_LIMIT = 1000;
const MAX_TELEMETRY_LIMIT = 200;
const STRICT_INTEGER_PATTERN = /^-?\d+$/;

/** Dependencies injected into {@link registerJobRoutes}. */
export interface JobRoutesDependencies {
  readonly jobStore: JobStore;
  readonly accountPool: AccountPool;
  readonly telemetryService?: TelemetryService;
}

/** Persisted video job record enriched with the owning account's current display label. */
export interface JobListItem extends VideoJobRecord {
  readonly accountLabel: string | null;
}

/** JSON response payload returned by `GET /admin/api/jobs`. */
export interface JobsListResponse {
  readonly jobs: JobListItem[];
  readonly total: number;
}

interface ParsedJobQuery {
  readonly status?: UpstreamVideoJobStatus;
  readonly accountId?: string;
  readonly limit?: number;
}

function isJobStatus(value: string): value is UpstreamVideoJobStatus {
  return VALID_JOB_STATUSES.has(value);
}

function parseJobQuery(searchParams: URLSearchParams): ParsedJobQuery {
  let status: UpstreamVideoJobStatus | undefined;
  if (searchParams.has('status')) {
    const raw = (searchParams.get('status') ?? '').trim();
    if (!isJobStatus(raw)) {
      throw validationError(
        'Query parameter "status" must be one of: queued, in_progress, completed, failed, cancelled',
        { param: 'status' },
      );
    }
    status = raw;
  }

  let accountId: string | undefined;
  if (searchParams.has('accountId')) {
    const raw = (searchParams.get('accountId') ?? '').trim();
    if (raw.length === 0) {
      throw validationError('Query parameter "accountId" must be a non-empty string', {
        param: 'accountId',
      });
    }
    accountId = raw;
  }

  let limit: number | undefined;
  if (searchParams.has('limit')) {
    const raw = (searchParams.get('limit') ?? '').trim();
    if (!STRICT_INTEGER_PATTERN.test(raw)) {
      throw validationError(
        `Query parameter "limit" must be an integer between 1 and ${MAX_JOB_LIMIT}`,
        { param: 'limit' },
      );
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_JOB_LIMIT) {
      throw validationError(
        `Query parameter "limit" must be an integer between 1 and ${MAX_JOB_LIMIT}`,
        { param: 'limit' },
      );
    }
    limit = parsed;
  }

  return {
    ...(status !== undefined ? { status } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function parseTimestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function isTelemetryTimeRange(value: string): value is TelemetryTimeRange {
  return VALID_TELEMETRY_RANGES.has(value);
}

function parseTelemetryQuery(searchParams: URLSearchParams): {
  readonly range: TelemetryTimeRange;
  readonly tzOffsetMinutes?: number;
  readonly limit?: number;
} {
  let range: TelemetryTimeRange = '24h';
  if (searchParams.has('range')) {
    const raw = (searchParams.get('range') ?? '').trim();
    if (!isTelemetryTimeRange(raw)) {
      throw validationError(
        'Query parameter "range" must be one of: today, 24h, 7d, 30d, all',
        { param: 'range' },
      );
    }
    range = raw;
  }

  let tzOffsetMinutes: number | undefined;
  if (searchParams.has('tzOffset')) {
    const raw = (searchParams.get('tzOffset') ?? '').trim();
    if (!STRICT_INTEGER_PATTERN.test(raw)) {
      throw validationError('Query parameter "tzOffset" must be an integer', { param: 'tzOffset' });
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < -840 || parsed > 840) {
      throw validationError('Query parameter "tzOffset" must be between -840 and 840', {
        param: 'tzOffset',
      });
    }
    tzOffsetMinutes = parsed;
  }

  let limit: number | undefined;
  if (searchParams.has('limit')) {
    const raw = (searchParams.get('limit') ?? '').trim();
    if (!STRICT_INTEGER_PATTERN.test(raw)) {
      throw validationError(
        `Query parameter "limit" must be an integer between 1 and ${MAX_TELEMETRY_LIMIT}`,
        { param: 'limit' },
      );
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_TELEMETRY_LIMIT) {
      throw validationError(
        `Query parameter "limit" must be an integer between 1 and ${MAX_TELEMETRY_LIMIT}`,
        { param: 'limit' },
      );
    }
    limit = parsed;
  }

  return {
    range,
    ...(tzOffsetMinutes !== undefined ? { tzOffsetMinutes } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

/**
 * Registers the admin-only video jobs listing and station telemetry endpoints:
 * - `GET /admin/api/jobs`
 * - `GET /admin/api/telemetry`
 */
export function registerJobRoutes(
  registrar: RouteRegistrar,
  deps: JobRoutesDependencies,
): void {
  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/jobs',
    handler: async (ctx) => {
      const { status, accountId, limit } = parseJobQuery(ctx.url.searchParams);
      const [allJobs, accounts] = await Promise.all([
        deps.jobStore.list(),
        deps.accountPool.listAccounts(),
      ]);

      const accountLabelById = new Map<string, string>();
      for (const account of accounts) {
        accountLabelById.set(account.id, account.label);
      }

      const filtered = allJobs.filter((job) => {
        if (status !== undefined && job.status !== status) {
          return false;
        }
        if (accountId !== undefined && job.accountId !== accountId) {
          return false;
        }
        return true;
      });

      const sorted = filtered.slice().sort((left, right) => {
        const rightMs = parseTimestampMs(right.createdAt);
        const leftMs = parseTimestampMs(left.createdAt);
        if (rightMs !== leftMs) {
          return rightMs > leftMs ? 1 : -1;
        }
        return 0;
      });

      const total = sorted.length;
      const visible = limit !== undefined ? sorted.slice(0, limit) : sorted;
      const jobs: JobListItem[] = visible.map((job) => ({
        ...job,
        accountLabel: accountLabelById.get(job.accountId) ?? null,
      }));

      const payload: JobsListResponse = {
        jobs,
        total,
      };
      sendJson(ctx.res, 200, payload);
    },
  });

  if (deps.telemetryService !== undefined) {
    const telemetryService = deps.telemetryService;
    registrar.registerRoute({
      method: 'GET',
      pattern: '/admin/api/telemetry',
      handler: async (ctx) => {
        const query = parseTelemetryQuery(ctx.url.searchParams);
        const snapshot = await telemetryService.getSnapshot(query);
        sendJson(ctx.res, 200, snapshot);
      },
    });
  }
}
