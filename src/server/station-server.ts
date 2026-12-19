import fs from 'node:fs/promises';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { type ApiKeyPublicRecord, ApiKeyService } from '../auth/api-key-service.ts';
import {
  type CdpStatusProvider,
  HttpCdpStatusProvider,
} from '../cdp/cdp-status-provider.ts';
import type { StationConfig } from '../config.ts';
import {
  StationError,
  isStationError,
  methodNotAllowedError,
  notFoundError,
  validationError,
} from '../errors/station-error.ts';
import {
  type GmailCreateDriver,
  HandsGmailCreateDriver,
} from '../intake/gmail-create.ts';
import { IntakeRunnerService } from '../intake/intake-runner.ts';
import type { StationLogger } from '../logger.ts';
import { AccountPool } from '../pool/account-pool.ts';
import { EgressRouter } from '../proxy/egress-router.ts';
import {
  type EgressRouteProbeFn,
  EgressStatusService,
} from '../proxy/egress-status.ts';
import { ProxyRegistry } from '../proxy/proxy-registry.ts';
import { ProxyTester } from '../proxy/proxy-tester.ts';
import { ProxyTransport } from '../proxy/proxy-transport.ts';
import { WireproxyManager } from '../proxy/wireproxy-manager.ts';
import {
  HandsDaemonTransport,
  HandsGuiReloginExecutor,
} from '../relogin/hands-gui-driver.ts';
import {
  type ReloginExecutor,
  ReloginService,
} from '../relogin/relogin-service.ts';
import {
  KeepAliveScheduler,
  type SchedulerTimer,
} from '../scheduler/keep-alive-scheduler.ts';
import { createMuseSessionPinger } from '../scheduler/muse-session-pinger.ts';
import type { SessionPinger } from '../scheduler/session-pinger.ts';
import { IdempotencyStore } from '../storage/idempotency-store.ts';
import { IntakeStore } from '../storage/intake-store.ts';
import { JobStore, isTerminalVideoJobStatus } from '../storage/job-store.ts';
import { MediaStore } from '../storage/media-store.ts';
import { TelemetryStore } from '../storage/telemetry-store.ts';
import { TestLogStore } from '../storage/test-log-store.ts';
import { VaultStore } from '../storage/vault-store.ts';
import { AccountTester } from '../upstream/account-tester.ts';
import { MuseUpstreamClient } from '../upstream/muse-upstream-client.ts';
import {
  HttpNanoBananaClient,
  type FirefoxProcessChecker,
  type NanoBananaProvider,
} from '../upstream/nano-banana-client.ts';
import { PoolDispatcher } from '../upstream/pool-dispatcher.ts';
import type { UpstreamClient } from '../upstream/upstream-client.ts';
import {
  matchRoutePath,
  parsePathname,
  readJsonBody,
  sendJson,
  sendStationError,
} from './http-utils.ts';
import {
  authenticateV1Request,
  isAdminApiPath,
  isV1Path,
  validateAdminOriginHeaders,
  validateLoopbackHostHeader,
} from './middleware/auth-middleware.ts';
import {
  executeWithIdempotency,
  isIdempotentV1Candidate,
} from './middleware/idempotency-middleware.ts';
import { registerAccountRoutes } from './routes/account-routes.ts';
import { registerBatchRoutes } from './routes/batch-routes.ts';
import { registerIntakeRoutes } from './routes/intake-routes.ts';
import { registerJobRoutes } from './routes/job-routes.ts';
import { registerProxyRoutes } from './routes/proxy-routes.ts';
import { registerReloginRoutes } from './routes/relogin-routes.ts';
import { registerTestRoutes } from './routes/test-routes.ts';
import { registerUiRoutes } from './routes/ui-routes.ts';
import { registerV1Routes } from './routes/v1-routes.ts';
import { registerVaultRoutes } from './routes/vault-routes.ts';
import {
  type DrainingJobInfo,
  RestartDrainCoordinator,
} from './restart-drain.ts';
import { TelemetryService } from './telemetry-service.ts';

/** Live account-pool summary counts returned by `GET /health`. */
export interface PoolHealthCounts {
  readonly total: number;
  readonly enabled: number;
  readonly disabled: number;
}

/** JSON response payload returned by `GET /health`. */
export interface HealthPayload {
  readonly status: 'ok';
  readonly uptimeMs: number;
  readonly pool: PoolHealthCounts;
}

/** Per-request execution context passed to route handlers. */
export interface RouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly pathname: string;
  readonly params: Readonly<Record<string, string>>;
  readonly config: StationConfig;
  readonly logger: StationLogger;
  readonly apiKey?: ApiKeyPublicRecord;
}

/** Async or sync handler function for a registered HTTP route. */
export type RouteHandler = (ctx: RouteContext) => Promise<void> | void;

/** Route registration descriptor. */
export interface RouteDefinition {
  readonly method: string;
  readonly pattern: string;
  readonly handler: RouteHandler;
}

/** Bound listening address returned when {@link StationServer.start} succeeds. */
export interface StationAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

/** Construction options for {@link StationServer}. */
export interface StationServerOptions {
  readonly config: StationConfig;
  readonly logger: StationLogger;
  readonly apiKeyService?: ApiKeyService;
  readonly accountPool?: AccountPool;
  readonly proxyRegistry?: ProxyRegistry;
  readonly testLogStore?: TestLogStore;
  readonly proxyTransport?: ProxyTransport;
  readonly proxyTester?: ProxyTester;
  readonly egressRouter?: EgressRouter;
  readonly wireproxyManager?: WireproxyManager;
  readonly egressStatusService?: EgressStatusService;
  readonly egressProbeFn?: EgressRouteProbeFn;
  readonly idempotencyStore?: IdempotencyStore;
  readonly jobStore?: JobStore;
  readonly telemetryStore?: TelemetryStore;
  readonly telemetryService?: TelemetryService;
  readonly vaultStore?: VaultStore;
  readonly intakeStore?: IntakeStore;
  readonly mediaStore?: MediaStore;
  readonly upstreamClient?: UpstreamClient;
  readonly nanoBananaProvider?: NanoBananaProvider;
  readonly nanoBananaFirefoxProcessChecker?: FirefoxProcessChecker;
  readonly poolDispatcher?: PoolDispatcher;
  readonly accountTester?: AccountTester;
  readonly cdpStatusProvider?: CdpStatusProvider;
  readonly sessionPinger?: SessionPinger;
  readonly keepAliveScheduler?: KeepAliveScheduler;
  readonly keepAliveTimer?: SchedulerTimer;
  readonly reloginExecutor?: ReloginExecutor;
  readonly reloginService?: ReloginService;
  readonly reloginWatchdogTimer?: SchedulerTimer;
  readonly intakeRunner?: IntakeRunnerService;
  readonly gmailDriver?: GmailCreateDriver;
  readonly poolStatsProvider?: () => PoolHealthCounts;
  readonly onRestart?: () => Promise<void> | void;
  readonly restartDrainTimeoutMs?: number;
  readonly restartDrainPollIntervalMs?: number;
  readonly immediateRestartDelayMs?: number;
  readonly clock?: () => number;
  readonly uiPublicDir?: string;
  readonly uiCompiledDir?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function cleanupStaleTempFiles(storageDir: string, logger: StationLogger): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(storageDir, { withFileTypes: true });
  } catch (error: unknown) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return;
    }
    throw error;
  }

  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.tmp')) {
      const targetPath = path.join(storageDir, entry.name);
      await fs.rm(targetPath, { force: true });
      logger.info('Removed stale temporary storage file', { file: entry.name });
    }
  }
}

/**
 * Localhost HTTP server skeleton for Muse Station.
 */
export class StationServer {
  readonly apiKeyService: ApiKeyService;
  readonly accountPool: AccountPool;
  readonly proxyRegistry: ProxyRegistry;
  readonly testLogStore: TestLogStore;
  readonly proxyTransport: ProxyTransport;
  readonly proxyTester: ProxyTester;
  readonly egressRouter: EgressRouter;
  readonly wireproxyManager: WireproxyManager;
  readonly egressStatusService: EgressStatusService;
  readonly idempotencyStore: IdempotencyStore;
  readonly jobStore: JobStore;
  readonly telemetryStore: TelemetryStore;
  readonly telemetryService: TelemetryService;
  readonly vaultStore: VaultStore;
  readonly intakeStore: IntakeStore;
  readonly mediaStore: MediaStore;
  readonly upstreamClient: UpstreamClient;
  readonly nanoBananaProvider: NanoBananaProvider;
  readonly poolDispatcher: PoolDispatcher;
  readonly accountTester: AccountTester;
  readonly cdpStatusProvider: CdpStatusProvider;
  readonly keepAliveScheduler: KeepAliveScheduler;
  readonly reloginService: ReloginService;
  readonly intakeRunner: IntakeRunnerService;
  readonly drainCoordinator: RestartDrainCoordinator;
  private readonly config: StationConfig;
  private readonly logger: StationLogger;
  private readonly poolStatsProvider: () => PoolHealthCounts;
  private readonly clock: () => number;
  private readonly routes: RouteDefinition[] = [];
  private readonly shutdownHooks: Array<() => Promise<void> | void> = [];

  private server: http.Server | null = null;
  private address: StationAddress | null = null;
  private startedAtMs: number | null = null;

  constructor(options: StationServerOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.clock = options.clock ?? (() => Date.now());
    this.apiKeyService =
      options.apiKeyService ??
      new ApiKeyService({
        filePath: path.join(this.config.storageDir, 'keys.json'),
        clock: () => new Date(this.clock()),
      });
    this.accountPool =
      options.accountPool ??
      new AccountPool({
        filePath: path.join(this.config.storageDir, 'accounts.json'),
        clock: () => new Date(this.clock()),
        redactor: this.logger.redactor,
      });
    this.proxyRegistry =
      options.proxyRegistry ??
      new ProxyRegistry({
        filePath: path.join(this.config.storageDir, 'proxies.json'),
        clock: () => new Date(this.clock()),
        redactor: this.logger.redactor,
        accountPool: this.accountPool,
      });
    this.testLogStore =
      options.testLogStore ??
      new TestLogStore({
        filePath: path.join(this.config.storageDir, 'test-logs.json'),
        clock: () => new Date(this.clock()),
        redactor: this.logger.redactor,
      });
    this.proxyTransport =
      options.proxyTransport ??
      new ProxyTransport({
        proxyRegistry: this.proxyRegistry,
        logger: this.logger,
        defaultTimeoutMs: this.config.proxyTestTimeoutMs,
      });
    this.egressRouter =
      options.egressRouter ??
      new EgressRouter({
        redactor: this.logger.redactor,
        logger: this.logger,
      });
    this.wireproxyManager =
      options.wireproxyManager ??
      new WireproxyManager({
        enabled: this.config.wireproxyEnabled,
        binaryPath: this.config.wireproxyBinPath,
        configDir: this.config.wireproxyConfigDir,
        healthCheckIntervalMs: this.config.wireproxyHealthIntervalMs,
        getNeededProxyUrls: async () => {
          const enabledAccounts = await this.accountPool.listEnabledAccountsInternal();
          const urls = new Set<string>();
          for (const account of enabledAccounts) {
            const resolved = this.egressRouter.resolveRoute(account);
            if (resolved.mode === 'socks5') {
              urls.add(resolved.proxyId);
            }
          }
          return urls;
        },
        logger: this.logger,
        redactor: this.logger.redactor,
        clock: () => new Date(this.clock()),
      });
    this.registerShutdownHook(async () => {
      await this.wireproxyManager.stop();
    });
    this.proxyTester =
      options.proxyTester ??
      new ProxyTester({
        proxyRegistry: this.proxyRegistry,
        testLogStore: this.testLogStore,
        logger: this.logger,
        transport: this.proxyTransport,
        probeUrl: this.config.probeUrl,
        timeoutMs: this.config.proxyTestTimeoutMs,
        concurrency: this.config.proxyTestConcurrency,
        clock: () => new Date(this.clock()),
      });
    this.idempotencyStore =
      options.idempotencyStore ??
      new IdempotencyStore({
        filePath: path.join(this.config.storageDir, 'idempotency.json'),
        clock: () => new Date(this.clock()),
      });
    this.telemetryStore =
      options.telemetryStore ??
      new TelemetryStore({
        filePath: path.join(this.config.storageDir, 'telemetry.json'),
        clock: () => new Date(this.clock()),
        redactor: this.logger.redactor,
      });
    this.mediaStore =
      options.mediaStore ??
      new MediaStore({
        mediaDir: path.join(this.config.storageDir, 'media'),
      });
    this.jobStore =
      options.jobStore ??
      new JobStore({
        filePath: path.join(this.config.storageDir, 'jobs.json'),
        archiveFilePath: path.join(this.config.storageDir, 'jobs-archive.jsonl'),
        onJobsRotated: async (rotated) => {
          await this.telemetryService.handleRotatedJobs(rotated);
        },
        clock: () => new Date(this.clock()),
        redactor: this.logger.redactor,
      });
    this.telemetryService =
      options.telemetryService ??
      new TelemetryService({
        telemetryStore: this.telemetryStore,
        jobStore: this.jobStore,
        mediaStore: this.mediaStore,
        accountPool: this.accountPool,
        egressRouter: this.egressRouter,
        clock: () => new Date(this.clock()),
      });
    this.egressStatusService =
      options.egressStatusService ??
      new EgressStatusService({
        wireproxyManager: this.wireproxyManager,
        accountPool: this.accountPool,
        egressRouter: this.egressRouter,
        proxyTransport: this.proxyTransport,
        probeUrl: this.config.probeUrl,
        probeTimeoutMs: this.config.proxyTestTimeoutMs,
        probeRouteFn: options.egressProbeFn,
        logger: this.logger,
        redactor: this.logger.redactor,
        clock: () => new Date(this.clock()),
      });
    this.drainCoordinator = new RestartDrainCoordinator({
      listPersistedActiveJobs: async (): Promise<readonly DrainingJobInfo[]> => {
        const jobs = await this.jobStore.listExisting();
        const active: DrainingJobInfo[] = [];
        for (const job of jobs) {
          if (!isTerminalVideoJobStatus(job.status)) {
            active.push({
              id: job.jobId,
              kind: 'video',
              model: job.model,
              status: job.status,
              startedAt: job.createdAt,
            });
          }
        }
        return active;
      },
      onRestart: options.onRestart,
      drainTimeoutMs: options.restartDrainTimeoutMs ?? this.config.restartDrainTimeoutMs,
      pollIntervalMs: options.restartDrainPollIntervalMs,
      immediateRestartDelayMs: options.immediateRestartDelayMs,
      clock: this.clock,
      logger: this.logger,
    });
    this.vaultStore =
      options.vaultStore ??
      new VaultStore({
        filePath: path.join(this.config.storageDir, 'vault.json'),
        clock: () => new Date(this.clock()),
      });
    this.intakeStore =
      options.intakeStore ??
      new IntakeStore({
        filePath: path.join(this.config.storageDir, 'intake.json'),
        clock: () => new Date(this.clock()),
      });
    this.upstreamClient =
      options.upstreamClient ??
      new MuseUpstreamClient({
        transport: this.proxyTransport,
        baseUrl: this.config.museBaseUrl,
        noiseBaseUrl: this.config.museNoiseBaseUrl,
        mediaStore: this.mediaStore,
        getMediaBaseUrl: () =>
          this.address?.url ?? `http://${this.config.host}:${this.config.port}`,
        requestTimeoutMs: this.config.upstreamRequestTimeoutMs,
        chatTimeoutMs: this.config.upstreamChatTimeoutMs,
        imageTimeoutMs: this.config.upstreamImageTimeoutMs,
        imageNoMediaGraceMs: this.config.imageNoMediaGraceMs,
        videoTimeoutMs: this.config.upstreamVideoTimeoutMs,
        videoNoMediaGraceMs: this.config.videoNoMediaGraceMs,
        pingTimeoutMs: this.config.upstreamPingTimeoutMs,
        egressRouter: this.egressRouter,
        onCookiesRotated: async (accountId, rotatedCookies) => {
          await this.accountPool.persistRotatedCookies(accountId, rotatedCookies);
        },
        getAccount: async (accountId) => this.accountPool.getAccountInternal(accountId),
        onVideoJobUpdated: async (upstreamJob) => {
          const existing = await this.jobStore.findByUpstreamJobId(upstreamJob.id);
          if (existing === null || isTerminalVideoJobStatus(existing.status)) {
            return;
          }
          const owner = await this.accountPool.getAccountInternal(existing.accountId);
          if (owner === null) {
            return;
          }
          const nextOutput =
            upstreamJob.output !== undefined
              ? upstreamJob.output
              : upstreamJob.videoUrl !== undefined
                ? { videoUrl: upstreamJob.videoUrl, urls: [upstreamJob.videoUrl] }
                : existing.output;
          const nextError =
            upstreamJob.errorCode !== undefined
              ? {
                  code: upstreamJob.errorCode,
                  message: upstreamJob.errorMessage ?? 'Upstream video job failed',
                }
              : existing.error;
          const nextBytes =
            upstreamJob.status === 'completed' && nextOutput !== null
              ? await this.telemetryService.resolveVideoJobBytes({
                  ...existing,
                  output: nextOutput,
                })
              : existing.bytes;
          await this.jobStore.update(existing.jobId, {
            status: upstreamJob.status,
            output: nextOutput,
            error: nextError,
            ...(nextBytes !== undefined && nextBytes !== null
              ? { bytes: Math.max(existing.bytes ?? 0, nextBytes) }
              : {}),
          });
          this.drainCoordinator.notifyJobStateChanged();
        },
        logger: this.logger,
        redactor: this.logger.redactor,
        clock: () => new Date(this.clock()),
      });
    if (this.upstreamClient instanceof MuseUpstreamClient) {
      const museClient = this.upstreamClient;
      this.registerShutdownHook(() => {
        museClient.close();
      });
    }
    this.nanoBananaProvider =
      options.nanoBananaProvider ??
      new HttpNanoBananaClient({
        bridgeUrl: this.config.nanoBananaBridgeUrl,
        mediaStore: this.mediaStore,
        getMediaBaseUrl: () =>
          this.address?.url ?? `http://${this.config.host}:${this.config.port}`,
        requestTimeoutMs: this.config.nanoBananaTimeoutMs,
        healthTimeoutMs: this.config.nanoBananaHealthTimeoutMs,
        ...(options.nanoBananaFirefoxProcessChecker !== undefined
          ? { firefoxProcessChecker: options.nanoBananaFirefoxProcessChecker }
          : {}),
        logger: this.logger,
        redactor: this.logger.redactor,
        clock: () => new Date(this.clock()),
      });
    this.poolDispatcher =
      options.poolDispatcher ??
      new PoolDispatcher({
        accountPool: this.accountPool,
        upstreamClient: this.upstreamClient,
        clock: () => new Date(this.clock()),
        redactor: this.logger.redactor,
      });
    this.accountTester =
      options.accountTester ??
      new AccountTester({
        accountPool: this.accountPool,
        upstreamClient: this.upstreamClient,
        testLogStore: this.testLogStore,
        egressRouter: this.egressRouter,
        videoTestPollIntervalMs: this.config.videoTestPollIntervalMs,
        videoTestTimeoutMs: this.config.videoTestTimeoutMs,
        logger: this.logger,
        redactor: this.logger.redactor,
        clock: () => new Date(this.clock()),
      });
    this.cdpStatusProvider =
      options.cdpStatusProvider ??
      new HttpCdpStatusProvider({
        endpoint: this.config.cdpEndpoint,
        timeoutMs: this.config.cdpProbeTimeoutMs,
        logger: this.logger,
      });
    this.keepAliveScheduler =
      options.keepAliveScheduler ??
      new KeepAliveScheduler({
        accountPool: this.accountPool,
        pinger:
          options.sessionPinger ??
          createMuseSessionPinger(this.upstreamClient, this.logger.redactor),
        intervalMs: this.config.keepAliveIntervalMs,
        clock: () => new Date(this.clock()),
        timer: options.keepAliveTimer,
        logger: this.logger,
      });
    const handsTransport = new HandsDaemonTransport({
      handsDir: this.config.handsDir,
      clock: this.clock,
    });
    const reloginExecutor =
      options.reloginExecutor ??
      new HandsGuiReloginExecutor({
        museBaseUrl: this.config.museBaseUrl,
        handsTransport,
        defaultDownloadsDir:
          this.config.downloadsDir ?? path.join(os.homedir(), 'Downloads'),
        logger: this.logger,
      });
    this.reloginService =
      options.reloginService ??
      new ReloginService({
        accountPool: this.accountPool,
        vaultStore: this.vaultStore,
        accountTester: this.accountTester,
        testLogStore: this.testLogStore,
        reloginMapPath: this.config.reloginMapPath,
        executor: reloginExecutor,
        enabled: this.config.reloginEnabled,
        watchdogEnabled: this.config.reloginWatchdogEnabled,
        watchdogIntervalMs: this.config.reloginWatchdogIntervalMs,
        failedCooldownMs: this.config.reloginFailedCooldownMs,
        timer: options.reloginWatchdogTimer,
        clock: () => new Date(this.clock()),
        logger: this.logger,
        redactor: this.logger.redactor,
      });
    this.intakeRunner =
      options.intakeRunner ??
      new IntakeRunnerService({
        intakeStore: this.intakeStore,
        vaultStore: this.vaultStore,
        accountPool: this.accountPool,
        accountTester: this.accountTester,
        reloginService: this.reloginService,
        executor: reloginExecutor,
        reloginMapPath: this.config.reloginMapPath,
        tzRouteDir: this.config.tzRouteDir,
        chromeUserDataDir: this.config.chromeUserDataDir,
        clock: () => new Date(this.clock()),
        logger: this.logger,
        redactor: this.logger.redactor,
        gmailDriver:
          options.gmailDriver ??
          new HandsGmailCreateDriver({
            handsTransport,
            logger: this.logger,
          }),
      });
    this.poolStatsProvider =
      options.poolStatsProvider ?? (() => this.accountPool.getHealthCounts());

    this.registerRoute({
      method: 'GET',
      pattern: '/health',
      handler: (ctx) => {
        const now = this.clock();
        const uptimeMs = this.startedAtMs === null ? 0 : Math.max(0, now - this.startedAtMs);
        const payload: HealthPayload = {
          status: 'ok',
          uptimeMs,
          pool: this.poolStatsProvider(),
        };
        sendJson(ctx.res, 200, payload);
      },
    });

    this.registerAdminKeyRoutes();
    registerAccountRoutes(
      this,
      this.accountPool,
      this.cdpStatusProvider,
      this.nanoBananaProvider,
    );
    registerProxyRoutes(this, this.proxyRegistry, this.proxyTester);
    this.registerRoute({
      method: 'GET',
      pattern: '/admin/api/wireproxy',
      handler: async (ctx) => {
        const probeParam = ctx.url.searchParams.get('probe') ?? ctx.url.searchParams.get('sync');
        const shouldProbe = probeParam === '1' || probeParam === 'true';
        const routes = await this.egressStatusService.listRoutes({ probe: shouldProbe });
        sendJson(ctx.res, 200, {
          instances: this.wireproxyManager.getStatuses(),
          routes,
        });
      },
    });
    this.registerRoute({
      method: 'GET',
      pattern: '/admin/api/station/restart',
      handler: async (ctx) => {
        const status = await this.drainCoordinator.getStatus();
        sendJson(ctx.res, 200, status);
      },
    });
    this.registerRoute({
      method: 'POST',
      pattern: '/admin/api/station/restart',
      handler: async (ctx) => {
        const status = await this.drainCoordinator.requestRestart();
        sendJson(ctx.res, 202, status);
      },
    });
    this.registerRoute({
      method: 'POST',
      pattern: '/admin/api/station/restart/cancel',
      handler: async (ctx) => {
        const result = await this.drainCoordinator.cancelDrain();
        sendJson(ctx.res, 200, result);
      },
    });
    registerTestRoutes(this, {
      accountTester: this.accountTester,
      testLogStore: this.testLogStore,
    });
    registerJobRoutes(this, {
      jobStore: this.jobStore,
      accountPool: this.accountPool,
      telemetryService: this.telemetryService,
    });
    registerBatchRoutes(this, {
      poolDispatcher: this.poolDispatcher,
      accountPool: this.accountPool,
      upstreamClient: this.upstreamClient,
      jobStore: this.jobStore,
      mediaStore: this.mediaStore,
    });
    registerVaultRoutes(this, {
      vaultStore: this.vaultStore,
      accountPool: this.accountPool,
    });
    registerIntakeRoutes(this, {
      intakeStore: this.intakeStore,
      vaultStore: this.vaultStore,
      accountPool: this.accountPool,
      egressRouter: this.egressRouter,
      intakeRunner: this.intakeRunner,
      logger: this.logger,
      clock: () => new Date(this.clock()),
    });
    registerReloginRoutes(this, {
      reloginService: this.reloginService,
    });
    registerV1Routes(this, {
      poolDispatcher: this.poolDispatcher,
      accountPool: this.accountPool,
      upstreamClient: this.upstreamClient,
      jobStore: this.jobStore,
      mediaStore: this.mediaStore,
      telemetryStore: this.telemetryStore,
      egressRouter: this.egressRouter,
      nanoBananaProvider: this.nanoBananaProvider,
      jobDrainGuard: this.drainCoordinator,
      onJobStateChanged: () => {
        this.drainCoordinator.notifyJobStateChanged();
      },
      logger: this.logger,
      redactor: this.logger.redactor,
      clock: () => new Date(this.clock()),
    });
    registerUiRoutes(this, {
      publicDir: options.uiPublicDir,
      compiledDir: options.uiCompiledDir,
    });
  }

  /** Registers or replaces an HTTP route handler on the server router. */
  registerRoute(route: RouteDefinition): void {
    const normalized: RouteDefinition = {
      method: route.method.toUpperCase(),
      pattern: route.pattern,
      handler: route.handler,
    };
    const existingIndex = this.routes.findIndex(
      (entry) => entry.method === normalized.method && entry.pattern === normalized.pattern,
    );
    if (existingIndex !== -1) {
      this.routes[existingIndex] = normalized;
      return;
    }
    this.routes.push(normalized);
  }

  /** Registers a cleanup hook invoked during {@link stop}. */
  registerShutdownHook(hook: () => Promise<void> | void): void {
    this.shutdownHooks.push(hook);
  }

  /** Returns the active listening address, or `null` when stopped. */
  getAddress(): StationAddress | null {
    return this.address;
  }

  /** Starts the HTTP server after cleaning stale `.tmp` files in `storageDir`. */
  async start(): Promise<StationAddress> {
    if (this.address !== null) {
      return this.address;
    }

    await cleanupStaleTempFiles(this.config.storageDir, this.logger);
    await this.accountPool.initialize();
    await this.proxyRegistry.initialize();
    await this.vaultStore.initialize();
    await this.wireproxyManager.start();

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.config.port, this.config.host);
      });
    } catch (error: unknown) {
      await this.wireproxyManager.stop().catch(() => undefined);
      throw error;
    }

    const rawAddress = server.address();
    const boundPort =
      typeof rawAddress === 'object' && rawAddress !== null ? rawAddress.port : this.config.port;
    const boundHost = this.config.host;
    const boundAddress: StationAddress = {
      host: boundHost,
      port: boundPort,
      url: `http://${boundHost}:${boundPort}`,
    };

    this.server = server;
    this.address = boundAddress;
    this.startedAtMs = this.clock();
    this.keepAliveScheduler.start();
    this.reloginService.startWatchdog();
    await this.resumePersistedVideoJobs();
    this.logger.info('Muse Station HTTP server listening', {
      host: boundAddress.host,
      port: boundAddress.port,
    });

    return boundAddress;
  }

  /** Resumes background polling for any non-terminal video jobs persisted in `storage/jobs.json`. */
  private async resumePersistedVideoJobs(): Promise<void> {
    if (typeof this.upstreamClient.resumeVideoJob !== 'function') {
      return;
    }

    const persistedJobs = await this.jobStore.listExisting();
    let resumedCount = 0;

    for (const job of persistedJobs) {
      if (isTerminalVideoJobStatus(job.status)) {
        continue;
      }
      const owningAccount = await this.accountPool.getAccountInternal(job.accountId);
      if (owningAccount === null) {
        this.logger.warn('Skipping startup resume for video job with deleted owning account', {
          jobId: job.jobId,
          upstreamJobId: job.upstreamJobId,
          accountId: job.accountId,
        });
        continue;
      }
      this.upstreamClient.resumeVideoJob(owningAccount, {
        id: job.upstreamJobId,
        model: job.model,
        status: job.status,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
      });
      resumedCount += 1;
    }

    if (resumedCount > 0) {
      this.logger.info('Resumed persisted non-terminal video jobs on startup', {
        count: resumedCount,
      });
    }
  }

  /** Gracefully stops registered background hooks and closes the HTTP server. */
  async stop(): Promise<void> {
    this.drainCoordinator.dispose();
    const activeServer = this.server;
    if (activeServer === null) {
      await this.keepAliveScheduler.stop();
      await this.intakeRunner.waitForIdle();
      await this.reloginService.stop();
      await this.wireproxyManager.stop();
      return;
    }

    this.server = null;
    this.address = null;
    this.startedAtMs = null;

    try {
      await this.keepAliveScheduler.stop();
    } catch (error: unknown) {
      this.logger.error('Failed to stop keep-alive scheduler', { error });
    }

    try {
      await this.intakeRunner.waitForIdle();
    } catch (error: unknown) {
      this.logger.error('Failed to stop intake runner service', { error });
    }

    try {
      await this.reloginService.stop();
    } catch (error: unknown) {
      this.logger.error('Failed to stop relogin service', { error });
    }

    for (let index = this.shutdownHooks.length - 1; index >= 0; index -= 1) {
      const hook = this.shutdownHooks[index];
      if (hook === undefined) {
        continue;
      }
      try {
        await hook();
      } catch (error: unknown) {
        this.logger.error('Shutdown hook failed', { error });
      }
    }

    await new Promise<void>((resolve, reject) => {
      activeServer.close((error) => {
        if (error !== undefined && error !== null) {
          reject(error);
          return;
        }
        resolve();
      });
      activeServer.closeIdleConnections();
      activeServer.closeAllConnections();
    });

    this.logger.info('Muse Station HTTP server stopped');
  }

  private registerAdminKeyRoutes(): void {
    this.registerRoute({
      method: 'POST',
      pattern: '/admin/api/keys',
      handler: async (ctx) => {
        const body = await readJsonBody(ctx.req, {
          maxBytes: ctx.config.maxBodyBytes,
          allowEmpty: true,
        });

        let label = '';
        if (body !== undefined) {
          if (!isRecord(body)) {
            throw validationError('Request body must be a JSON object');
          }
          const rawLabel = body['label'];
          if (rawLabel !== undefined) {
            if (typeof rawLabel !== 'string') {
              throw validationError('Field "label" must be a string', { param: 'label' });
            }
            label = rawLabel;
          }
        }

        const created = await this.apiKeyService.createKey({ label });
        sendJson(ctx.res, 201, {
          key: created.key,
          apiKey: created.record,
        });
      },
    });

    this.registerRoute({
      method: 'GET',
      pattern: '/admin/api/keys',
      handler: async (ctx) => {
        const keys = await this.apiKeyService.listKeys();
        sendJson(ctx.res, 200, { keys });
      },
    });

    this.registerRoute({
      method: 'DELETE',
      pattern: '/admin/api/keys/:id',
      handler: async (ctx) => {
        const id = ctx.params['id'] ?? '';
        const revoked = await this.apiKeyService.revokeKey(id);
        if (revoked === null) {
          throw notFoundError(`API key "${id}" not found`);
        }
        sendJson(ctx.res, 200, { apiKey: revoked });
      },
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', `http://${this.config.host}:${this.config.port}`);
    const pathname = parsePathname(req.url);

    if (isAdminApiPath(pathname)) {
      res.setHeader('Cache-Control', 'no-store');
    }

    try {
      const validatedHost = validateLoopbackHostHeader(req.headers.host);

      if (isAdminApiPath(pathname)) {
        validateAdminOriginHeaders(method, validatedHost, req.headers);
      }

      let authenticatedKey: ApiKeyPublicRecord | undefined;
      if (isV1Path(pathname)) {
        authenticatedKey = await authenticateV1Request(req, this.apiKeyService);
      }

      const staticMatches: Array<{ route: RouteDefinition; params: Readonly<Record<string, string>> }> = [];
      const paramMatches: Array<{ route: RouteDefinition; params: Readonly<Record<string, string>> }> = [];
      const wildcardMatches: Array<{ route: RouteDefinition; params: Readonly<Record<string, string>> }> = [];

      for (const route of this.routes) {
        const params = matchRoutePath(route.pattern, pathname);
        if (params === null) {
          continue;
        }
        if (route.pattern.endsWith('/*')) {
          wildcardMatches.push({ route, params });
        } else if (route.pattern.includes(':')) {
          paramMatches.push({ route, params });
        } else {
          staticMatches.push({ route, params });
        }
      }

      const candidateMatches =
        staticMatches.length > 0
          ? staticMatches
          : paramMatches.length > 0
            ? paramMatches
            : wildcardMatches;
      const allowedMethods = new Set<string>();
      for (const match of candidateMatches) {
        if (match.route.method === method) {
          const invokeHandler = async (targetRes: ServerResponse): Promise<void> => {
            await match.route.handler({
              req,
              res: targetRes,
              url,
              pathname,
              params: match.params,
              config: this.config,
              logger: this.logger,
              apiKey: authenticatedKey,
            });
          };

          if (isIdempotentV1Candidate(method, pathname) && authenticatedKey !== undefined) {
            await executeWithIdempotency({
              req,
              res,
              method,
              requestPath: `${pathname}${url.search}`,
              apiKeyId: authenticatedKey.id,
              maxBodyBytes: this.config.maxBodyBytes,
              store: this.idempotencyStore,
              redactor: this.logger.redactor,
              execute: invokeHandler,
            });
          } else {
            await invokeHandler(res);
          }
          return;
        }
        allowedMethods.add(match.route.method);
      }

      if (allowedMethods.size > 0) {
        sendStationError(
          res,
          methodNotAllowedError(
            `Method ${method} is not allowed for ${pathname}`,
            Array.from(allowedMethods),
          ),
          this.logger.redactor,
        );
        return;
      }

      sendStationError(
        res,
        notFoundError(`Route ${method} ${pathname} not found`),
        this.logger.redactor,
      );
    } catch (error: unknown) {
      if (res.headersSent) {
        this.logger.error('Unhandled error after headers were sent', {
          method,
          pathname,
          error,
        });
        res.end();
        return;
      }

      if (!isStationError(error)) {
        this.logger.error('Unhandled HTTP request error', {
          method,
          pathname,
          error,
        });
      }

      sendStationError(res, error, this.logger.redactor);
    }
  }
}
