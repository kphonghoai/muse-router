import { sanitizeDisplayText } from './dom-utils.ts';

/** Minimal fetch request init accepted by {@link FetchLike}. */
export interface FetchRequestInitLike {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** Minimal fetch response interface consumed by {@link AdminApiClient}. */
export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  text(): Promise<string>;
}

/** Injectable fetch function signature for deterministic offline testing. */
export type FetchLike = (url: string, init?: FetchRequestInitLike) => Promise<FetchResponseLike>;

/** Response returned by `GET /health`. */
export interface HealthResponse {
  readonly status: 'ok';
  readonly uptimeMs: number;
  readonly pool: {
    readonly total: number;
    readonly enabled: number;
    readonly disabled: number;
  };
}

/** Chrome CDP status value reported by `GET /admin/api/dashboard`. */
export type DashboardCdpStatusValue = 'running' | 'stopped' | 'unavailable';

/** Aggregated pool summary returned by `GET /admin/api/dashboard`. */
export interface DashboardPoolSummary {
  readonly total: number;
  readonly enabled: number;
  readonly disabled: number;
  readonly healthy: number;
  readonly expired: number;
  readonly totalRequests: number;
  readonly totalSuccesses: number;
  readonly totalFailures: number;
}

/** Nano Banana local Gemini web bridge status surfaced on `GET /admin/api/dashboard`. */
export interface DashboardNanoBananaStatus {
  readonly available: boolean;
  readonly reachable: boolean;
  readonly cookieConfigured: boolean;
  readonly clientReady: boolean;
  readonly generationsToday: number | null;
  readonly dailyCap: number | null;
  readonly remainingToday: number | null;
  readonly provider: string | null;
  readonly backend: string | null;
  readonly firefoxRunning?: boolean | null;
  readonly lastGenerationSuccessAt?: string | null;
  readonly lastGenerationFailureAt?: string | null;
  readonly lastGenerationError?: string;
  readonly unavailableReason?: string;
  readonly error?: string;
}

/** Response returned by `GET /admin/api/dashboard`. */
export interface DashboardResponse {
  readonly pool: DashboardPoolSummary;
  readonly cdp: {
    readonly status: DashboardCdpStatusValue;
  };
  readonly nanoBanana?: DashboardNanoBananaStatus;
}

/** Non-secret API key metadata returned by `/admin/api/keys`. */
export interface ApiKeyItem {
  readonly id: string;
  readonly label: string;
  readonly prefix: string;
  readonly last4: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

/** Response returned by `GET /admin/api/keys`. */
export interface ListApiKeysResponse {
  readonly keys: ApiKeyItem[];
}

/** Response returned once by `POST /admin/api/keys`. */
export interface CreateApiKeyResponse {
  readonly key: string;
  readonly apiKey: ApiKeyItem;
}

/** Response returned by `DELETE /admin/api/keys/:id`. */
export interface RevokeApiKeyResponse {
  readonly apiKey: ApiKeyItem;
}

/** Masked account record returned by `/admin/api/accounts`. */
export interface MaskedAccountItem {
  readonly id: string;
  readonly label: string;
  readonly cookies: {
    readonly hasHatchSess: boolean;
    readonly hasHatchVml: boolean;
    readonly hasHatchGw: boolean;
    readonly hasHatchNativeAuthDevice: boolean;
  };
  readonly enabled: boolean;
  readonly disabledReason: string | null;
  readonly proxyId: string;
  readonly plan: string | null;
  readonly tokenCredit: number | null;
  readonly quota?: {
    readonly plan: string | null;
    readonly weeklyUsedPercent: number | null;
    readonly weeklyResetAt: string | null;
    readonly extraTokensLeft: string | null;
    readonly checkedAt: string;
  } | null;
  readonly vmCooldownUntil?: string | null;
  readonly stats: {
    readonly requestCount: number;
    readonly successCount: number;
    readonly failureCount: number;
    readonly lastUsedAt: string | null;
  };
  readonly keepAlive: {
    readonly lastPingAt: string | null;
    readonly lastStatus: 'unknown' | 'ok' | 'session_expired' | 'error';
    readonly lastError?: string;
  };
  readonly needsRelogin?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Cumulative lifetime counters returned alongside account lists. */
export interface AccountPoolMeta {
  readonly totalRequests: number;
  readonly totalSuccesses: number;
  readonly totalFailures: number;
}

/** Response returned by `GET /admin/api/accounts`. */
export interface ListAccountsResponse {
  readonly accounts: MaskedAccountItem[];
  readonly poolMeta: AccountPoolMeta;
}

/** Response returned by single-account endpoints. */
export interface SingleAccountResponse {
  readonly account: MaskedAccountItem;
}

/** Payload for `POST /admin/api/accounts/import/fields`. */
export interface ImportAccountFieldsPayload {
  readonly hatch_sess: string;
  readonly hatch_vml?: string;
  readonly hatch_gw?: string;
  readonly hatch_native_auth_device?: string;
  readonly label?: string;
  readonly proxyId?: string;
}

/** Payload for `POST /admin/api/accounts/import/cookie-string`. */
export interface ImportAccountCookieStringPayload {
  readonly cookieString: string;
  readonly label?: string;
  readonly proxyId?: string;
}

/** Per-line validation error returned by bulk imports. */
export interface ImportErrorItem {
  readonly line: number;
  readonly reason: string;
}

/** Response returned by bulk account imports. */
export interface BulkAccountImportResponse {
  readonly importedCount: number;
  readonly failedCount: number;
  readonly accounts: MaskedAccountItem[];
  readonly errors: ImportErrorItem[];
}

/** Payload for `PATCH /admin/api/accounts/:id`. */
export interface UpdateAccountPayload {
  readonly label?: string;
  readonly proxyId?: string;
}

/** Response returned by `DELETE /admin/api/accounts/:id`. */
export interface DeleteAccountResponse {
  readonly deleted: boolean;
  readonly id: string;
}

/** Latest connectivity test metadata for a registered HTTP proxy. */
export interface ProxyTestMetadata {
  readonly status: 'ok' | 'failed' | 'untested';
  readonly exitIp: string | null;
  readonly countryCode: string | null;
  readonly countryName: string | null;
  readonly latencyMs: number | null;
  readonly testedAt: string | null;
  readonly error: string | null;
}

/** Masked HTTP proxy record returned by `/admin/api/proxies`. */
export interface MaskedProxyItem {
  readonly id: string;
  readonly displayName: string | null;
  readonly type: 'HTTP';
  readonly host: string;
  readonly port: number;
  readonly username: string | null;
  readonly hasPassword: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastTest: ProxyTestMetadata | null;
  readonly assignedAccountCount?: number;
}

/** Response returned by `GET /admin/api/proxies`. */
export interface ListProxiesResponse {
  readonly proxies: MaskedProxyItem[];
}

/** Payload for `POST /admin/api/proxies`. */
export interface CreateProxyPayload {
  readonly type?: 'HTTP';
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly displayName?: string;
}

/** Response returned by `POST /admin/api/proxies/bulk`. */
export interface BulkProxyImportResponse {
  readonly importedCount: number;
  readonly skippedCount: number;
  readonly invalidCount: number;
  readonly proxies: MaskedProxyItem[];
  readonly errors: ImportErrorItem[];
}

/** Diagnostic test log entry returned by `/admin/api/test-logs`. */
export interface TestLogItem {
  readonly id: string;
  readonly at: string;
  readonly testType: 'proxy' | 'cookie' | 'video';
  readonly accountId: string | null;
  readonly proxyId: string | null;
  readonly route: 'direct' | 'proxy';
  readonly classification: 'ok' | 'failed' | 'region_blocked' | 'session_expired' | 'error';
  readonly durationMs: number;
  readonly message: string;
  readonly guidance: string | null;
}

/** Response returned by `POST /admin/api/proxies/:id/test`. */
export interface ProxyTestOutcomeResponse {
  readonly proxy: MaskedProxyItem;
  readonly result?: ProxyTestMetadata;
  readonly testLog: TestLogItem;
}

/** Aggregate summary returned by `POST /admin/api/proxies/test-all`. */
export interface ProxyTestAllSummary {
  readonly total: number;
  readonly ok: number;
  readonly failed: number;
}

/** Response returned by `POST /admin/api/proxies/test-all`. */
export interface ProxyTestAllResponse {
  readonly results: ProxyTestOutcomeResponse[];
  readonly summary?: ProxyTestAllSummary;
  readonly testedCount?: number;
  readonly okCount?: number;
  readonly failedCount?: number;
}

/** Response returned by `DELETE /admin/api/proxies/:id`. */
export interface DeleteProxyResponse {
  readonly deleted: boolean;
  readonly id: string;
  readonly unassignedAccountCount?: number;
  readonly resetAccountIds?: readonly string[];
}

/** Response returned by `POST /admin/api/accounts/:id/test`. */
export interface AccountTestOutcomeResponse {
  readonly account: MaskedAccountItem;
  readonly testLog: TestLogItem;
  readonly autoDisabled: boolean;
}

/** Optional query parameters for `GET /admin/api/test-logs`. */
export interface TestLogQueryFilter {
  readonly classification?: TestLogItem['classification'];
  readonly testType?: TestLogItem['testType'];
  readonly accountId?: string;
  readonly proxyId?: string;
  readonly limit?: number;
}

/** Response returned by `GET /admin/api/test-logs`. */
export interface ListTestLogsResponse {
  readonly entries: TestLogItem[];
  readonly total: number;
}

/** Non-secret media output references persisted for a completed video job. */
export interface VideoJobOutputItem {
  readonly videoUrl?: string;
  readonly fileRef?: string;
  readonly urls?: readonly string[];
}

/** Classified, pre-redacted error persisted on a failed video job. */
export interface VideoJobErrorItem {
  readonly code: string;
  readonly message: string;
}

/** Persisted `muse-video` job record returned by `GET /admin/api/jobs` (label pre-joined). */
export interface VideoJobItem {
  readonly jobId: string;
  readonly upstreamJobId: string;
  readonly accountId: string;
  readonly accountLabel: string | null;
  readonly accountLabelSnapshot?: string | null;
  readonly caller?: string | null;
  readonly route?: string | null;
  readonly bytes?: number | null;
  readonly model: string;
  readonly status: 'queued' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly output: VideoJobOutputItem | null;
  readonly error: VideoJobErrorItem | null;
}

/** Supported time-range filters for `GET /admin/api/telemetry`. */
export type TelemetryTimeRangeKey = 'today' | '24h' | '7d' | '30d' | 'all';

/** Single rolling throughput bucket returned inside `GET /admin/api/telemetry`. */
export interface TelemetryThroughputBucketItem {
  readonly ts: string;
  readonly label: string;
  readonly jobs: number;
  readonly ok: number;
  readonly failed: number;
  readonly bytes: number;
}

/** Live rolling throughput series returned inside `GET /admin/api/telemetry`. */
export interface TelemetryThroughputItem {
  readonly windowSeconds: number;
  readonly bucketSeconds: number;
  readonly buckets: readonly TelemetryThroughputBucketItem[];
  readonly currentJobsPerMin: number;
  readonly currentBytesPerSec: number;
  readonly activeJobs: number;
}

/** Overview telemetry summary counters returned by `GET /admin/api/telemetry`. */
export interface TelemetrySummaryItem {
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

/** Unified live access/job log entry returned by `GET /admin/api/telemetry`. */
export interface TelemetryAccessLogItem {
  readonly id: string;
  readonly jobId: string;
  readonly jobType: 'video' | 'image' | 'nano-banana' | 'chat';
  readonly model: string;
  readonly accountId: string | null;
  readonly accountLabel: string | null;
  readonly caller: string | null;
  readonly route: string | null;
  readonly status: 'queued' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
  readonly durationMs: number | null;
  readonly bytes: number;
  readonly bytesSource: 'measured' | 'estimated';
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

/** Response returned by `GET /admin/api/telemetry`. */
export interface TelemetrySnapshotItem {
  readonly range: TelemetryTimeRangeKey;
  readonly generatedAt: string;
  readonly summary: TelemetrySummaryItem;
  readonly throughput: TelemetryThroughputItem;
  readonly events: readonly TelemetryAccessLogItem[];
  readonly totalEvents: number;
}

/** Wireproxy managed instance status returned inside `GET /admin/api/wireproxy`. */
export interface WireproxyInstanceItem {
  readonly name: string;
  readonly proxyUrl: string;
  readonly host: string;
  readonly port: number;
  readonly needed: boolean;
  readonly state: string;
  readonly healthy: boolean;
  readonly pid: number | null;
  readonly restartCount: number;
  readonly latencyMs?: number | null;
  readonly lastCheckAt: string | null;
  readonly lastError: string | null;
}

/** Egress route status row returned inside `GET /admin/api/wireproxy`. */
export interface EgressRouteItem {
  readonly id: string;
  readonly name: string;
  readonly region: string;
  readonly mode: 'direct' | 'socks5';
  readonly proxyUrl: string;
  readonly state: string;
  readonly healthy: boolean;
  readonly needed: boolean;
  readonly exitIp: string | null;
  readonly countryCode: string | null;
  readonly countryName: string | null;
  readonly pingMs: number | null;
  readonly pid: number | null;
  readonly restartCount: number;
  readonly accountCount: number;
  readonly lastCheckAt: string | null;
  readonly lastError: string | null;
}

/** Response returned by `GET /admin/api/wireproxy`. */
export interface WireproxyStatusResponse {
  readonly instances: readonly WireproxyInstanceItem[];
  readonly routes?: readonly EgressRouteItem[];
}

/** Secret-free descriptor of a running job holding up Station restart drain. */
export interface DrainingJobSummary {
  readonly id: string;
  readonly kind: string;
  readonly model: string;
  readonly status: string;
  readonly startedAt: string;
}

/** Response returned by `POST /admin/api/station/restart` and `GET /admin/api/station/restart`. */
export interface StationRestartResponse {
  readonly ok: boolean;
  readonly status: string;
  readonly jobsRemaining?: number;
  readonly activeJobs?: readonly DrainingJobSummary[];
  readonly timeoutMs?: number;
  readonly remainingTimeoutMs?: number | null;
  readonly startedAt?: string | null;
  readonly deadlineAt?: string | null;
  readonly cancelled?: boolean;
  readonly message?: string;
}

/** Optional query parameters for `GET /admin/api/jobs`. */
export interface JobQueryFilter {
  readonly status?: VideoJobItem['status'];
  readonly accountId?: string;
  readonly limit?: number;
}

/** Response returned by `GET /admin/api/jobs`. */
export interface ListJobsResponse {
  readonly jobs: VideoJobItem[];
  readonly total: number;
}

/** Linked station account summary resolved for a vault entry (id + label only, never secrets). */
export interface VaultLinkedAccountItem {
  readonly id: string;
  readonly label: string;
}

/**
 * Masked vault entry returned by `/admin/api/vault`. The stored password is
 * exposed strictly as the `hasPassword` presence flag — never as a value.
 */
export interface VaultEntryItem {
  readonly id: string;
  readonly label: string;
  readonly email: string;
  readonly hasPassword: boolean;
  readonly accountId: string | null;
  readonly linkedAccount: VaultLinkedAccountItem | null;
  readonly needsRelogin?: boolean;
  readonly note: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Response returned by `GET /admin/api/vault`. */
export interface ListVaultEntriesResponse {
  readonly entries: VaultEntryItem[];
  readonly total: number;
}

/** Response returned by the vault create/read/update/delete endpoints. */
export interface SingleVaultEntryResponse {
  readonly entry: VaultEntryItem;
}

/** Payload accepted by `POST /admin/api/vault` (password is write-only). */
export interface CreateVaultEntryPayload {
  readonly label: string;
  readonly email: string;
  readonly password?: string;
  readonly accountId?: string | null;
  readonly note?: string;
}

/** Payload accepted by `PATCH /admin/api/vault/:id` (blank/absent password keeps the stored one). */
export interface UpdateVaultEntryPayload {
  readonly label?: string;
  readonly email?: string;
  readonly password?: string;
  readonly accountId?: string | null;
  readonly note?: string;
}

/** Canonical Proton egress route identifiers used by the Intake Wizard. */
export type IntakeProtonRouteId = 'direct' | 'vancouver' | 'tokyo' | 'singapore';

/** Overall lifecycle status of an Intake Wizard session. */
export type IntakeStatusValue = 'in_progress' | 'waiting_user' | 'completed' | 'failed';

/** Status of an individual step (1-7) in an Intake Wizard checklist. */
export type IntakeStepStatusValue =
  | 'pending'
  | 'in_progress'
  | 'waiting_user'
  | 'completed'
  | 'failed';

/** Single step entry inside an Intake Wizard record. */
export interface IntakeStepItem {
  readonly step: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  readonly key: string;
  readonly title: string;
  readonly actor: string;
  readonly status: IntakeStepStatusValue;
  readonly detail: string | null;
  readonly updatedAt: string | null;
}

/** Diagnostic capability summary recorded on an Intake Wizard session. */
export interface IntakeCapabilityItem {
  readonly cookie: string;
  readonly video: string | null;
  readonly videoCapable: boolean | null;
  readonly testedAt: string;
}

/** Manual muse.ai display-name confirmation status. */
export type IntakeMuseNameStatusValue = 'pending' | 'manual_confirmed';

/** Secret-free persisted Intake Wizard record returned by `/admin/api/intake*`. */
export interface IntakeRecordItem {
  readonly id: string;
  readonly email: string;
  readonly vaultEntryId: string | null;
  readonly hasPassword: boolean;
  readonly route: IntakeProtonRouteId;
  readonly routeRecommended: IntakeProtonRouteId;
  readonly routeWarning: string | null;
  readonly slot: string;
  readonly proposedName: string;
  readonly confirmedName: string | null;
  readonly stationLabel: string;
  readonly status: IntakeStatusValue;
  readonly currentStep: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  readonly steps: readonly IntakeStepItem[];
  readonly createdDate: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly profileDirectory?: string | null;
  readonly launcherPath?: string | null;
  readonly accountId?: string | null;
  readonly capability?: IntakeCapabilityItem | null;
  readonly museNameStatus?: IntakeMuseNameStatusValue | null;
  readonly lastError?: string | null;
  readonly gmail?: IntakeGmailItem | null;
}

/** Non-sensitive `gmail_create` step state (never password/phone/OTP). */
export interface IntakeGmailItem {
  readonly displayName: string;
  readonly username: string;
  readonly email: string;
  readonly birthDate: string | null;
  readonly status: 'pending' | 'waiting_user' | 'confirmed';
  readonly openedAt: string | null;
  readonly confirmedAt: string | null;
}

/** Payload for `POST /admin/api/intake/start-gmail` (non-sensitive only). */
export interface StartGmailIntakePayload {
  readonly displayName: string;
  readonly username: string;
  readonly birthDate?: string | null;
  readonly route?: IntakeProtonRouteId;
}

/** Plan returned by `POST /admin/api/intake/:id/gmail-run`. */
export interface GmailCreatePlanItem {
  readonly stepKey: 'gmail_create';
  readonly url: string;
  readonly email: string;
  readonly route: string;
  readonly routeLabel: string;
  readonly mode: 'chrome_profile' | 'launcher';
  readonly proxyUrl: string | null;
  readonly timezone: string;
  readonly profileDirectory: string;
  readonly debugPort: number;
  readonly launcherPath: string | null;
  readonly autofillFields: string[];
  readonly manualFields: readonly string[];
  readonly instructions: string;
}

/** Response returned by `POST /admin/api/intake/:id/gmail-run`. */
export interface RunGmailCreateResponse {
  readonly intake: IntakeRecordItem;
  readonly dryRun: boolean;
  readonly started: boolean;
  readonly waitingUser: boolean;
  readonly plan: GmailCreatePlanItem;
}

/** Route count and recommendation entry for one Proton route. */
export interface IntakeRouteAllocationEntry {
  readonly id: IntakeProtonRouteId;
  readonly label: string;
  readonly region: string;
  readonly proxyUrl: string;
  readonly poolCount: number;
  readonly vaultCount: number;
  readonly totalCount: number;
  readonly recommended: boolean;
  readonly crowded: boolean;
  readonly warning: string | null;
}

/** Route allocator summary snapshot returned by `/admin/api/intake*`. */
export interface IntakeRouteAllocationSnapshot {
  readonly recommendedRoute: IntakeProtonRouteId;
  readonly totalFleetCount: number;
  readonly crowdedThreshold: number;
  readonly capacityAdvisoryThreshold: number;
  readonly capacityWarning: string | null;
  readonly routes: readonly IntakeRouteAllocationEntry[];
}

/** Response returned by `GET /admin/api/intake`. */
export interface ListIntakesResponse {
  readonly intakes: IntakeRecordItem[];
  readonly total: number;
  readonly routeAllocation: IntakeRouteAllocationSnapshot;
  readonly dailyCreatedCount: number;
  readonly todayDate: string;
  readonly dailyLimitReminder: string;
  readonly nextSuggestion: {
    readonly slotNumber: number;
    readonly slot: string;
    readonly proposedName: string;
  };
}

/** Response returned by `GET /admin/api/intake/:id`. */
export interface SingleIntakeResponse {
  readonly intake: IntakeRecordItem;
  readonly routeAllocation?: IntakeRouteAllocationSnapshot;
}

/** Payload accepted by `POST /admin/api/intake/start` (password is write-only). */
export interface StartIntakePayload {
  readonly email: string;
  readonly password?: string;
  readonly route?: IntakeProtonRouteId;
}

/** Response returned by `POST /admin/api/intake/start`. */
export interface StartIntakeResponse {
  readonly intake: IntakeRecordItem;
  readonly vaultEntry: {
    readonly id: string;
    readonly label: string;
    readonly email: string;
    readonly hasPassword: boolean;
    readonly createdAt: string;
  };
  readonly routeAllocation: IntakeRouteAllocationSnapshot;
}

/** Payload accepted by `POST /admin/api/intake/:id/advance`. */
export interface AdvanceIntakePayload {
  readonly step?: number;
  readonly note?: string;
  readonly complete?: boolean;
}

/** Payload accepted by `POST /admin/api/intake/:id/confirm-name`. */
export interface ConfirmIntakeNamePayload {
  readonly name: string;
  readonly slot?: string;
  readonly complete?: boolean;
  readonly museNameApplied?: boolean;
}

/** Dry-run / launch execution plan returned by `/admin/api/intake/:id/run`. */
export interface IntakeLauncherPlanItem {
  readonly route: IntakeProtonRouteId;
  readonly routeLabel: string;
  readonly mode: 'chrome_profile' | 'launcher';
  readonly proxyUrl: string | null;
  readonly timezone: string;
  readonly profileDirectory: string;
  readonly profileNumber: number;
  readonly debugPort: number;
  readonly launcherPath: string | null;
  readonly content: string | null;
}

/** Response returned by `POST /admin/api/intake/:id/run` and `/resume`. */
export interface RunIntakeResponse {
  readonly intake: IntakeRecordItem;
  readonly dryRun: boolean;
  readonly started: boolean;
  readonly alreadyCompleted: boolean;
  readonly waitingUser: boolean;
  readonly plan: IntakeLauncherPlanItem | null;
}

/** Response returned by `DELETE /admin/api/intake/:id`. */
export interface DeleteIntakeResponse {
  readonly deleted: boolean;
  readonly id: string;
  readonly deletedVaultEntryId: string | null;
}

/** Structured error thrown by {@link AdminApiClient} on non-2xx or network failures. */
export class AdminApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly param: string | null;

  constructor(statusCode: number, code: string, message: string, param: string | null = null) {
    super(sanitizeDisplayText(message));
    this.name = 'AdminApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.param = param;
  }
}

/** Options accepted by {@link AdminApiClient}. */
export interface AdminApiClientOptions {
  readonly baseUrl?: string;
  readonly fetchFn?: FetchLike;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultBrowserFetch(url: string, init?: FetchRequestInitLike): Promise<FetchResponseLike> {
  return fetch(url, init);
}

function parseErrorEnvelope(
  statusCode: number,
  statusText: string,
  rawBody: string,
): AdminApiError {
  const trimmed = rawBody.trim();
  if (trimmed.length > 0) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainRecord(parsed) && isPlainRecord(parsed['error'])) {
        const errObj = parsed['error'];
        const message =
          typeof errObj['message'] === 'string' && errObj['message'].trim().length > 0
            ? errObj['message']
            : `HTTP ${statusCode} ${statusText}`;
        const code =
          typeof errObj['code'] === 'string' && errObj['code'].trim().length > 0
            ? errObj['code']
            : 'http_error';
        const param = typeof errObj['param'] === 'string' ? errObj['param'] : null;
        return new AdminApiError(statusCode, code, message, param);
      }
    } catch {
      // Fall through to plain-text sanitized error
    }
    return new AdminApiError(statusCode, 'http_error', trimmed);
  }
  return new AdminApiError(statusCode, 'http_error', `HTTP ${statusCode} ${statusText}`);
}

/**
 * Centralized typed HTTP client for Muse Station local Admin APIs.
 * Routes all UI requests through an injectable fetch adapter with clean error parsing
 * and zero console secret logging.
 */
/** One batch queue item returned by the batch engine. */
export interface BatchItemItem {
  readonly topic: string; readonly workerId: string; readonly accountId: string;
  readonly accountLabel: string | null; readonly status: string;
  readonly jobId: string | null; readonly videoUrl: string | null;
  readonly error: string | null; readonly startedAt: string | null; readonly completedAt: string | null;
}
/** Batch engine queue state snapshot. */
export interface BatchStateResponse {
  readonly status: string; readonly total: number; readonly completed: number;
  readonly failed: number; readonly running: number; readonly items: BatchItemItem[];
}

/** Lifecycle status of an automated relogin job. */
export type ReloginJobStatusItem =
  | 'queued'
  | 'running'
  | 'waiting_code'
  | 'manual'
  | 'done'
  | 'failed';

/** Public relogin job summary returned by `/admin/api/relogin` and `/admin/api/accounts/:id/relogin`. */
export interface ReloginJobItem {
  readonly jobId: string;
  readonly accountId: string;
  readonly accountLabel: string;
  readonly vaultEntryId: string | null;
  readonly slot: string | null;
  readonly profileDirectory: string | null;
  readonly route: string | null;
  readonly trigger: 'manual' | 'watchdog';
  readonly status: ReloginJobStatusItem;
  readonly phase: string;
  readonly reason: string | null;
  readonly errorCode: string | null;
  readonly requiresEmailCode: boolean;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
}

/** Response returned by `POST /admin/api/accounts/:id/relogin`. */
export interface ReloginEnqueueResponse {
  readonly ok: boolean;
  readonly deduplicated: boolean;
  readonly queuePosition: number | null;
  readonly job: ReloginJobItem;
}

/** Response returned by `GET /admin/api/accounts/:id/relogin`. */
export interface AccountReloginStatusResponse {
  readonly accountId: string;
  readonly job: ReloginJobItem | null;
  readonly queuePosition: number | null;
  readonly globalRunning: boolean;
  readonly activeAccountId: string | null;
}

/** Response returned by `GET /admin/api/relogin`. */
export interface ReloginGlobalStatusResponse {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly activeJob: ReloginJobItem | null;
  readonly queuedCount: number;
  readonly jobs: readonly ReloginJobItem[];
  readonly watchdog: {
    readonly enabled: boolean;
    readonly intervalMs: number;
    readonly running: boolean;
    readonly scanInFlight: boolean;
    readonly lastScanAt: string | null;
    readonly lastEnqueuedCount: number;
  };
}

/** Typed HTTP client for Muse Station local Admin APIs. */
export class AdminApiClient {
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;

  constructor(options: AdminApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? defaultBrowserFetch;
  }

  /** Fetches station liveness and pool counts from `GET /health`. */
  getHealth(): Promise<HealthResponse> {
    return this.requestJson<HealthResponse>('GET', '/health');
  }

  /** Fetches telemetry KPIs, throughput series, and live access log from `GET /admin/api/telemetry`. */
  getTelemetry(options: {
    readonly range?: TelemetryTimeRangeKey;
    readonly tzOffsetMinutes?: number;
    readonly limit?: number;
  } = {}): Promise<TelemetrySnapshotItem> {
    const params = new URLSearchParams();
    if (options.range !== undefined) {
      params.set('range', options.range);
    }
    if (options.tzOffsetMinutes !== undefined && Number.isFinite(options.tzOffsetMinutes)) {
      params.set('tzOffset', String(Math.trunc(options.tzOffsetMinutes)));
    }
    if (options.limit !== undefined) {
      params.set('limit', String(options.limit));
    }
    const qs = params.toString();
    const requestPath = qs.length > 0 ? `/admin/api/telemetry?${qs}` : '/admin/api/telemetry';
    return this.requestJson<TelemetrySnapshotItem>('GET', requestPath);
  }

  /** Fetches wireproxy and egress route statuses from `GET /admin/api/wireproxy`. */
  getWireproxyStatus(options: { readonly probe?: boolean } = {}): Promise<WireproxyStatusResponse> {
    const requestPath =
      options.probe === true ? '/admin/api/wireproxy?probe=1' : '/admin/api/wireproxy';
    return this.requestJson<WireproxyStatusResponse>('GET', requestPath);
  }

  /** Triggers a safe Station self-restart via `POST /admin/api/station/restart`. */
  restartStation(): Promise<StationRestartResponse> {
    return this.requestJson<StationRestartResponse>('POST', '/admin/api/station/restart');
  }

  /** Fetches the current Station restart/drain status from `GET /admin/api/station/restart`. */
  getRestartStatus(): Promise<StationRestartResponse> {
    return this.requestJson<StationRestartResponse>('GET', '/admin/api/station/restart');
  }

  /** Cancels an active Station restart drain via `POST /admin/api/station/restart/cancel`. */
  cancelStationRestart(): Promise<StationRestartResponse> {
    return this.requestJson<StationRestartResponse>('POST', '/admin/api/station/restart/cancel');
  }

  /** Fetches pool summary and Chrome CDP status from `GET /admin/api/dashboard`. */
  getDashboard(): Promise<DashboardResponse> {
    return this.requestJson<DashboardResponse>('GET', '/admin/api/dashboard');
  }

  /** Lists non-secret `m2a_` API key metadata from `GET /admin/api/keys`. */
  listApiKeys(): Promise<ListApiKeysResponse> {
    return this.requestJson<ListApiKeysResponse>('GET', '/admin/api/keys');
  }

  /** Creates a new `m2a_` API key via `POST /admin/api/keys`. */
  createApiKey(label?: string): Promise<CreateApiKeyResponse> {
    return this.requestJson<CreateApiKeyResponse>('POST', '/admin/api/keys', {
      label: label ?? '',
    });
  }

  /** Revokes an existing `m2a_` API key via `DELETE /admin/api/keys/:id`. */
  revokeApiKey(id: string): Promise<RevokeApiKeyResponse> {
    return this.requestJson<RevokeApiKeyResponse>(
      'DELETE',
      `/admin/api/keys/${encodeURIComponent(id)}`,
    );
  }

  /** Lists masked accounts and cumulative pool counters from `GET /admin/api/accounts`. */
  listAccounts(): Promise<ListAccountsResponse> {
    return this.requestJson<ListAccountsResponse>('GET', '/admin/api/accounts');
  }

  /** Retrieves a single masked account from `GET /admin/api/accounts/:id`. */
  getAccount(id: string): Promise<SingleAccountResponse> {
    return this.requestJson<SingleAccountResponse>(
      'GET',
      `/admin/api/accounts/${encodeURIComponent(id)}`,
    );
  }

  /** Updates mutable account properties via `PATCH /admin/api/accounts/:id`. */
  updateAccount(id: string, patch: UpdateAccountPayload): Promise<SingleAccountResponse> {
    return this.requestJson<SingleAccountResponse>(
      'PATCH',
      `/admin/api/accounts/${encodeURIComponent(id)}`,
      patch,
    );
  }

  /** Enables an account via `POST /admin/api/accounts/:id/enable`. */
  enableAccount(id: string): Promise<SingleAccountResponse> {
    return this.requestJson<SingleAccountResponse>(
      'POST',
      `/admin/api/accounts/${encodeURIComponent(id)}/enable`,
    );
  }

  /** Disables an account via `POST /admin/api/accounts/:id/disable`. */
  disableAccount(id: string, reason?: string): Promise<SingleAccountResponse> {
    const payload = reason !== undefined ? { reason } : undefined;
    return this.requestJson<SingleAccountResponse>(
      'POST',
      `/admin/api/accounts/${encodeURIComponent(id)}/disable`,
      payload,
    );
  }

  /** Permanently deletes an account via `DELETE /admin/api/accounts/:id`. */
  deleteAccount(id: string): Promise<DeleteAccountResponse> {
    return this.requestJson<DeleteAccountResponse>(
      'DELETE',
      `/admin/api/accounts/${encodeURIComponent(id)}`,
    );
  }

  /** Imports a single account via structured cookie fields (`POST /admin/api/accounts/import/fields`). */
  importAccountFields(payload: ImportAccountFieldsPayload): Promise<SingleAccountResponse> {
    return this.requestJson<SingleAccountResponse>(
      'POST',
      '/admin/api/accounts/import/fields',
      payload,
    );
  }

  /** Imports one or more accounts from cookie strings (`POST /admin/api/accounts/import/cookie-string`). */
  importAccountCookieString(
    payload: ImportAccountCookieStringPayload,
  ): Promise<BulkAccountImportResponse> {
    return this.requestJson<BulkAccountImportResponse>(
      'POST',
      '/admin/api/accounts/import/cookie-string',
      payload,
    );
  }

  /** Restores an exported account pool JSON payload (`POST /admin/api/accounts/import/pool`). */
  importAccountPool(payload: unknown): Promise<BulkAccountImportResponse> {
    return this.requestJson<BulkAccountImportResponse>(
      'POST',
      '/admin/api/accounts/import/pool',
      payload,
    );
  }

  /** Exports the full account pool JSON backup (`POST /admin/api/accounts/export`). */
  exportAccountPool(): Promise<unknown> {
    return this.requestJson<unknown>('POST', '/admin/api/accounts/export');
  }

  /** Triggers a diagnostic cookie or video test for an account (`POST /admin/api/accounts/:id/test`). */
  runAccountTest(
    id: string,
    payload: { readonly kind: 'cookie' | 'video'; readonly durationSec?: number },
  ): Promise<AccountTestOutcomeResponse> {
    return this.requestJson<AccountTestOutcomeResponse>(
      'POST',
      `/admin/api/accounts/${encodeURIComponent(id)}/test`,
      payload,
    );
  }

  /** Lists masked HTTP proxies from `GET /admin/api/proxies`. */
  listProxies(): Promise<ListProxiesResponse> {
    return this.requestJson<ListProxiesResponse>('GET', '/admin/api/proxies');
  }

  /** Registers a single HTTP proxy via `POST /admin/api/proxies`. */
  createProxy(payload: CreateProxyPayload): Promise<{ readonly proxy: MaskedProxyItem }> {
    return this.requestJson<{ readonly proxy: MaskedProxyItem }>(
      'POST',
      '/admin/api/proxies',
      payload,
    );
  }

  /** Imports multiple HTTP proxies from multi-line text via `POST /admin/api/proxies/bulk`. */
  importProxiesBulk(text: string): Promise<BulkProxyImportResponse> {
    return this.requestJson<BulkProxyImportResponse>('POST', '/admin/api/proxies/bulk', { text });
  }

  /** Tests connectivity for a single proxy via `POST /admin/api/proxies/:id/test`. */
  testProxy(id: string): Promise<ProxyTestOutcomeResponse> {
    return this.requestJson<ProxyTestOutcomeResponse>(
      'POST',
      `/admin/api/proxies/${encodeURIComponent(id)}/test`,
    );
  }

  /** Tests all registered proxies in batch via `POST /admin/api/proxies/test-all`. */
  testAllProxies(): Promise<ProxyTestAllResponse> {
    return this.requestJson<ProxyTestAllResponse>('POST', '/admin/api/proxies/test-all');
  }

  /** Deletes a registered proxy via `DELETE /admin/api/proxies/:id`. */
  deleteProxy(id: string): Promise<DeleteProxyResponse> {
    return this.requestJson<DeleteProxyResponse>(
      'DELETE',
      `/admin/api/proxies/${encodeURIComponent(id)}`,
    );
  }

  /** Queries persisted diagnostic test logs via `GET /admin/api/test-logs`. */
  listTestLogs(filter: TestLogQueryFilter = {}): Promise<ListTestLogsResponse> {
    const params = new URLSearchParams();
    if (filter.classification !== undefined) {
      params.set('classification', filter.classification);
    }
    if (filter.testType !== undefined) {
      params.set('testType', filter.testType);
    }
    if (filter.accountId !== undefined && filter.accountId.trim().length > 0) {
      params.set('accountId', filter.accountId.trim());
    }
    if (filter.proxyId !== undefined && filter.proxyId.trim().length > 0) {
      params.set('proxyId', filter.proxyId.trim());
    }
    if (filter.limit !== undefined) {
      params.set('limit', String(filter.limit));
    }
    const queryString = params.toString();
    const requestPath =
      queryString.length > 0 ? `/admin/api/test-logs?${queryString}` : '/admin/api/test-logs';
    return this.requestJson<ListTestLogsResponse>('GET', requestPath);
  }

  /** Queries persisted video jobs via `GET /admin/api/jobs`. */
  listJobs(filter: JobQueryFilter = {}): Promise<ListJobsResponse> {
    const params = new URLSearchParams();
    if (filter.status !== undefined) {
      params.set('status', filter.status);
    }
    if (filter.accountId !== undefined && filter.accountId.trim().length > 0) {
      params.set('accountId', filter.accountId.trim());
    }
    if (filter.limit !== undefined) {
      params.set('limit', String(filter.limit));
    }
    const queryString = params.toString();
    const requestPath =
      queryString.length > 0 ? `/admin/api/jobs?${queryString}` : '/admin/api/jobs';
    return this.requestJson<ListJobsResponse>('GET', requestPath);
  }

  /** Lists masked vault entries from `GET /admin/api/vault` (passwords only as presence flags). */
  listVaultEntries(): Promise<ListVaultEntriesResponse> {
    return this.requestJson<ListVaultEntriesResponse>('GET', '/admin/api/vault');
  }

  /** Creates a vault entry via `POST /admin/api/vault` (the password is write-only and never echoed back). */
  createVaultEntry(payload: CreateVaultEntryPayload): Promise<SingleVaultEntryResponse> {
    return this.requestJson<SingleVaultEntryResponse>('POST', '/admin/api/vault', payload);
  }

  /** Updates a vault entry via `PATCH /admin/api/vault/:id` (blank/absent password keeps the stored one). */
  updateVaultEntry(
    id: string,
    patch: UpdateVaultEntryPayload,
  ): Promise<SingleVaultEntryResponse> {
    return this.requestJson<SingleVaultEntryResponse>(
      'PATCH',
      `/admin/api/vault/${encodeURIComponent(id)}`,
      patch,
    );
  }

  /** Permanently deletes a vault entry via `DELETE /admin/api/vault/:id`. */
  deleteVaultEntry(id: string): Promise<SingleVaultEntryResponse> {
    return this.requestJson<SingleVaultEntryResponse>(
      'DELETE',
      `/admin/api/vault/${encodeURIComponent(id)}`,
    );
  }

  getBatchState(): Promise<BatchStateResponse> {
    return this.requestJson<BatchStateResponse>('GET', '/admin/api/batch');
  }
  startBatch(payload: unknown): Promise<BatchStateResponse> {
    return this.requestJson<BatchStateResponse>('POST', '/admin/api/batch/start', payload);
  }
  batchControl(action: 'pause' | 'stop' | 'retry'): Promise<BatchStateResponse> {
    return this.requestJson<BatchStateResponse>('POST', `/admin/api/batch/${action}`, {});
  }
  mergeBatch(): Promise<{ merged: string; clips: number }> {
    return this.requestJson('POST', '/admin/api/batch/merge', {});
  }

  /** Enqueues a GUI auto-relogin job for `id` (`POST /admin/api/accounts/:id/relogin`). */
  triggerAccountRelogin(id: string): Promise<ReloginEnqueueResponse> {
    return this.requestJson<ReloginEnqueueResponse>(
      'POST',
      `/admin/api/accounts/${encodeURIComponent(id)}/relogin`,
      {},
    );
  }

  /** Queries the current relogin job status for one account (`GET /admin/api/accounts/:id/relogin`). */
  getAccountReloginStatus(id: string): Promise<AccountReloginStatusResponse> {
    return this.requestJson<AccountReloginStatusResponse>(
      'GET',
      `/admin/api/accounts/${encodeURIComponent(id)}/relogin`,
    );
  }

  /** Queries global relogin queue and watchdog status (`GET /admin/api/relogin`). */
  getGlobalReloginStatus(): Promise<ReloginGlobalStatusResponse> {
    return this.requestJson<ReloginGlobalStatusResponse>('GET', '/admin/api/relogin');
  }

  /** Lists persisted Intake Wizard sessions and Proton route allocations (`GET /admin/api/intake`). */
  listIntakes(): Promise<ListIntakesResponse> {
    return this.requestJson<ListIntakesResponse>('GET', '/admin/api/intake');
  }

  /** Fetches one Intake Wizard session by `id` (`GET /admin/api/intake/:id`). */
  getIntake(id: string): Promise<SingleIntakeResponse> {
    return this.requestJson<SingleIntakeResponse>(
      'GET',
      `/admin/api/intake/${encodeURIComponent(id)}`,
    );
  }

  /** Starts a gmail_create intake before the Gmail exists (`POST /admin/api/intake/start-gmail`). */
  startGmailIntake(
    payload: StartGmailIntakePayload,
  ): Promise<{ intake: IntakeRecordItem; routeAllocation: IntakeRouteAllocationSnapshot }> {
    return this.requestJson('POST', '/admin/api/intake/start-gmail', payload);
  }

  /** Opens/dry-runs the gmail_create signup step (`POST /admin/api/intake/:id/gmail-run`). */
  runGmailCreate(
    id: string,
    payload: { readonly dryRun?: boolean } = {},
  ): Promise<RunGmailCreateResponse> {
    return this.requestJson<RunGmailCreateResponse>(
      'POST',
      `/admin/api/intake/${encodeURIComponent(id)}/gmail-run`,
      payload,
    );
  }

  /** Confirms Gmail created personally; password goes write-only to Vault. */
  confirmGmailCreated(
    id: string,
    payload: { readonly email?: string; readonly password?: string } = {},
  ): Promise<SingleIntakeResponse> {
    return this.requestJson<SingleIntakeResponse>(
      'POST',
      `/admin/api/intake/${encodeURIComponent(id)}/gmail-confirm`,
      payload,
    );
  }

  /** Starts a new Intake Wizard session (`POST /admin/api/intake/start`, write-only password). */
  startIntake(payload: StartIntakePayload): Promise<StartIntakeResponse> {
    return this.requestJson<StartIntakeResponse>('POST', '/admin/api/intake/start', payload);
  }

  /** Manually advances an Intake Wizard step (`POST /admin/api/intake/:id/advance`). */
  advanceIntake(id: string, payload: AdvanceIntakePayload = {}): Promise<SingleIntakeResponse> {
    return this.requestJson<SingleIntakeResponse>(
      'POST',
      `/admin/api/intake/${encodeURIComponent(id)}/advance`,
      payload,
    );
  }

  /** Starts or dry-runs an Intake Wizard session (`POST /admin/api/intake/:id/run`). */
  runIntake(id: string, payload: { readonly dryRun?: boolean } = {}): Promise<RunIntakeResponse> {
    return this.requestJson<RunIntakeResponse>(
      'POST',
      `/admin/api/intake/${encodeURIComponent(id)}/run`,
      payload,
    );
  }

  /** Resumes an Intake Wizard session after user verification or extension install (`POST /admin/api/intake/:id/resume`). */
  resumeIntake(id: string): Promise<RunIntakeResponse> {
    return this.requestJson<RunIntakeResponse>(
      'POST',
      `/admin/api/intake/${encodeURIComponent(id)}/resume`,
      {},
    );
  }

  /** Confirms the proposed Gà Con name and Station label (`POST /admin/api/intake/:id/confirm-name`). */
  confirmIntakeName(
    id: string,
    payload: ConfirmIntakeNamePayload,
  ): Promise<SingleIntakeResponse> {
    return this.requestJson<SingleIntakeResponse>(
      'POST',
      `/admin/api/intake/${encodeURIComponent(id)}/confirm-name`,
      payload,
    );
  }

  /** Deletes an Intake Wizard session (`DELETE /admin/api/intake/:id`), optionally removing its Vault entry. */
  deleteIntake(id: string, deleteVault = false): Promise<DeleteIntakeResponse> {
    const suffix = deleteVault ? '?deleteVault=true' : '';
    return this.requestJson<DeleteIntakeResponse>(
      'DELETE',
      `/admin/api/intake/${encodeURIComponent(id)}${suffix}`,
    );
  }

  private async requestJson<T>(method: string, requestPath: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${requestPath}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    let serializedBody: string | undefined;

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(body);
    }

    let response: FetchResponseLike;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : 'Network request failed';
      throw new AdminApiError(0, 'network_error', reason);
    }

    const rawText = await response.text();
    if (!response.ok) {
      throw parseErrorEnvelope(response.status, response.statusText, rawText);
    }

    if (rawText.trim().length === 0) {
      return JSON.parse('{}') as T;
    }

    try {
      return JSON.parse(rawText) as T;
    } catch {
      throw new AdminApiError(response.status, 'invalid_json', 'Server returned invalid JSON');
    }
  }
}
