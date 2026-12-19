import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ApiKeyService } from './auth/api-key-service.ts';
import type { CdpStatusProvider } from './cdp/cdp-status-provider.ts';
import { type LoadConfigOptions, type StationConfig, loadConfig } from './config.ts';
import type { IntakeRunnerService } from './intake/intake-runner.ts';
import { type StationLogger, createLogger } from './logger.ts';
import type { AccountPool } from './pool/account-pool.ts';
import type { ProxyRegistry } from './proxy/proxy-registry.ts';
import type { ProxyTester } from './proxy/proxy-tester.ts';
import type { ProxyTransport } from './proxy/proxy-transport.ts';
import type { KeepAliveScheduler, SchedulerTimer } from './scheduler/keep-alive-scheduler.ts';
import type { ReloginExecutor, ReloginService } from './relogin/relogin-service.ts';
import type { SessionPinger } from './scheduler/session-pinger.ts';
import type { IdempotencyStore } from './storage/idempotency-store.ts';
import type { IntakeStore } from './storage/intake-store.ts';
import type { JobStore } from './storage/job-store.ts';
import type { TestLogStore } from './storage/test-log-store.ts';
import type { AccountTester } from './upstream/account-tester.ts';
import type { NanoBananaProvider } from './upstream/nano-banana-client.ts';
import type { PoolDispatcher } from './upstream/pool-dispatcher.ts';
import type { UpstreamClient } from './upstream/upstream-client.ts';
import {
  type PoolHealthCounts,
  type StationAddress,
  StationServer,
} from './server/station-server.ts';

/** Options accepted by {@link startStation}. */
export interface StartStationOptions extends LoadConfigOptions {
  readonly logger?: StationLogger;
  readonly apiKeyService?: ApiKeyService;
  readonly accountPool?: AccountPool;
  readonly proxyRegistry?: ProxyRegistry;
  readonly testLogStore?: TestLogStore;
  readonly proxyTransport?: ProxyTransport;
  readonly proxyTester?: ProxyTester;
  readonly idempotencyStore?: IdempotencyStore;
  readonly intakeStore?: IntakeStore;
  readonly jobStore?: JobStore;
  readonly upstreamClient?: UpstreamClient;
  readonly nanoBananaProvider?: NanoBananaProvider;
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
  readonly poolStatsProvider?: () => PoolHealthCounts;
  readonly onRestart?: () => Promise<void> | void;
  readonly clock?: () => number;
}

/** Running Muse Station instance returned by {@link startStation}. */
export interface StartedStation {
  readonly config: StationConfig;
  readonly logger: StationLogger;
  readonly apiKeyService: ApiKeyService;
  readonly accountPool: AccountPool;
  readonly proxyRegistry: ProxyRegistry;
  readonly testLogStore: TestLogStore;
  readonly proxyTransport: ProxyTransport;
  readonly proxyTester: ProxyTester;
  readonly idempotencyStore: IdempotencyStore;
  readonly intakeStore: IntakeStore;
  readonly jobStore: JobStore;
  readonly upstreamClient: UpstreamClient;
  readonly nanoBananaProvider: NanoBananaProvider;
  readonly poolDispatcher: PoolDispatcher;
  readonly accountTester: AccountTester;
  readonly cdpStatusProvider: CdpStatusProvider;
  readonly keepAliveScheduler: KeepAliveScheduler;
  readonly reloginService: ReloginService;
  readonly intakeRunner: IntakeRunnerService;
  readonly server: StationServer;
  readonly address: StationAddress;
  readonly stop: () => Promise<void>;
}

/**
 * Determines whether the current ESM module URL matches the invoked CLI entry script.
 */
export function isMainModule(entryUrl: string, argvPath: string | undefined): boolean {
  if (argvPath === undefined || argvPath.trim().length === 0) {
    return false;
  }
  const entryPath = path.resolve(fileURLToPath(entryUrl));
  const invokedPath = path.resolve(argvPath);
  if (process.platform === 'win32') {
    return entryPath.toLowerCase() === invokedPath.toLowerCase();
  }
  return entryPath === invokedPath;
}

/**
 * Loads configuration, initializes the redacting logger, and starts the Muse Station server.
 */
export async function startStation(options: StartStationOptions = {}): Promise<StartedStation> {
  const config = loadConfig(options);
  const logger = options.logger ?? createLogger({ level: config.logLevel });
  const server = new StationServer({
    config,
    logger,
    apiKeyService: options.apiKeyService,
    accountPool: options.accountPool,
    proxyRegistry: options.proxyRegistry,
    testLogStore: options.testLogStore,
    proxyTransport: options.proxyTransport,
    proxyTester: options.proxyTester,
    idempotencyStore: options.idempotencyStore,
    intakeStore: options.intakeStore,
    jobStore: options.jobStore,
    upstreamClient: options.upstreamClient,
    nanoBananaProvider: options.nanoBananaProvider,
    poolDispatcher: options.poolDispatcher,
    accountTester: options.accountTester,
    cdpStatusProvider: options.cdpStatusProvider,
    sessionPinger: options.sessionPinger,
    keepAliveScheduler: options.keepAliveScheduler,
    keepAliveTimer: options.keepAliveTimer,
    reloginExecutor: options.reloginExecutor,
    reloginService: options.reloginService,
    reloginWatchdogTimer: options.reloginWatchdogTimer,
    intakeRunner: options.intakeRunner,
    poolStatsProvider: options.poolStatsProvider,
    onRestart: options.onRestart,
    clock: options.clock,
  });

  const address = await server.start();
  return {
    config,
    logger,
    apiKeyService: server.apiKeyService,
    accountPool: server.accountPool,
    proxyRegistry: server.proxyRegistry,
    testLogStore: server.testLogStore,
    proxyTransport: server.proxyTransport,
    proxyTester: server.proxyTester,
    idempotencyStore: server.idempotencyStore,
    intakeStore: server.intakeStore,
    jobStore: server.jobStore,
    upstreamClient: server.upstreamClient,
    nanoBananaProvider: server.nanoBananaProvider,
    poolDispatcher: server.poolDispatcher,
    accountTester: server.accountTester,
    cdpStatusProvider: server.cdpStatusProvider,
    keepAliveScheduler: server.keepAliveScheduler,
    reloginService: server.reloginService,
    intakeRunner: server.intakeRunner,
    server,
    address,
    stop: () => server.stop(),
  };
}

/** Minimal signal emitter interface used for testable graceful shutdown wiring. */
export interface SignalTarget {
  once(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

/**
 * Attaches idempotent `SIGINT` and `SIGTERM` shutdown handlers to a running station.
 */
export function attachShutdownHandlers(
  station: StartedStation,
  signalTarget: SignalTarget = process,
  onExit: (code: number) => void = (code) => {
    process.exit(code);
  },
): () => Promise<void> {
  let shuttingDown = false;
  const triggerShutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    station.logger.info('Received shutdown signal', { signal });
    try {
      await station.stop();
      onExit(0);
    } catch (error: unknown) {
      station.logger.error('Error during graceful shutdown', { error });
      onExit(1);
    }
  };

  signalTarget.once('SIGINT', () => {
    void triggerShutdown('SIGINT');
  });
  signalTarget.once('SIGTERM', () => {
    void triggerShutdown('SIGTERM');
  });

  return () => triggerShutdown('MANUAL');
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const entryScriptPath = fileURLToPath(import.meta.url);
  let activeStation: StartedStation | null = null;
  let restartStarted = false;

  void startStation({
    onRestart: async () => {
      if (restartStarted || activeStation === null) {
        return;
      }
      if (!fs.existsSync(entryScriptPath)) {
        throw new Error(`Station entry script not found: ${entryScriptPath}`);
      }
      restartStarted = true;
      const stationRef = activeStation;
      stationRef.logger.info('Restarting Muse Station safely via CLI supervisor');
      await stationRef.stop();
      const child = spawn(process.execPath, [entryScriptPath], {
        cwd: stationRef.config.workspaceRoot,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });
      child.unref();
      process.exit(0);
    },
  })
    .then((station) => {
      activeStation = station;
      attachShutdownHandlers(station);
    })
    .catch((error: unknown) => {
      const fallbackLogger = createLogger({ level: 'error' });
      fallbackLogger.error('Failed to start Muse Station', { error });
      process.exit(1);
    });
}
