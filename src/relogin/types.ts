/** Lifecycle status of an automated account relogin job. */
export type ReloginJobStatus =
  | 'queued'
  | 'running'
  | 'waiting_code'
  | 'manual'
  | 'done'
  | 'failed';

/** Fine-grained execution phase reported while a relogin job progresses. */
export type ReloginJobPhase =
  | 'queued'
  | 'checking_mapping'
  | 'launching_browser'
  | 'logging_in'
  | 'waiting_code'
  | 'exporting_cookies'
  | 'patching_cookies'
  | 'testing_cookie'
  | 'completed'
  | 'manual'
  | 'failed';

/** Source that initiated a relogin job. */
export type ReloginTrigger = 'manual' | 'watchdog';

/** Secret-free public status projection of a relogin job returned by admin APIs. */
export interface ReloginJobPublic {
  readonly jobId: string;
  readonly accountId: string;
  readonly accountLabel: string;
  readonly vaultEntryId: string | null;
  readonly slot: string | null;
  readonly profileDirectory: string | null;
  readonly route: string | null;
  readonly trigger: ReloginTrigger;
  readonly status: ReloginJobStatus;
  readonly phase: ReloginJobPhase;
  readonly reason: string | null;
  readonly errorCode: string | null;
  readonly requiresEmailCode: boolean;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
}

/** Result returned when requesting/enqueueing a relogin job for an account. */
export interface EnqueueReloginResult {
  readonly job: ReloginJobPublic;
  readonly deduplicated: boolean;
  readonly queuePosition: number | null;
}

/** Watchdog runtime state exposed on global relogin status responses. */
export interface ReloginWatchdogStatus {
  readonly enabled: boolean;
  readonly intervalMs: number;
  readonly running: boolean;
  readonly scanInFlight: boolean;
  readonly lastScanAt: string | null;
  readonly lastEnqueuedCount: number;
}

/** Global relogin queue and worker status snapshot returned by `GET /admin/api/relogin`. */
export interface ReloginGlobalStatus {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly activeJob: ReloginJobPublic | null;
  readonly queuedCount: number;
  readonly jobs: readonly ReloginJobPublic[];
  readonly watchdog: ReloginWatchdogStatus;
}

/** Per-account relogin status snapshot returned by `GET /admin/api/accounts/:id/relogin`. */
export interface AccountReloginStatus {
  readonly accountId: string;
  readonly job: ReloginJobPublic | null;
  readonly queuePosition: number | null;
  readonly globalRunning: boolean;
  readonly activeAccountId: string | null;
}
