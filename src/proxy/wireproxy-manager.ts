import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { REDACTED_VALUE, SecretRedactor, type StationLogger } from '../logger.ts';
import {
  type Socks5HealthCheckResult,
  checkSocks5Health,
} from './socks5-client.ts';

/** Default periodic health-check interval for managed wireproxy instances (15 seconds). */
export const DEFAULT_WIREPROXY_HEALTH_INTERVAL_MS = 15_000;

/** Default startup readiness wait timeout per wireproxy instance (5 seconds). */
export const DEFAULT_WIREPROXY_STARTUP_TIMEOUT_MS = 5_000;

/** Default health-probe timeout per SOCKS5 port check (2 seconds). */
export const DEFAULT_WIREPROXY_PROBE_TIMEOUT_MS = 2_000;

/** Default restart backoff delay after an unexpected wireproxy exit (2 seconds). */
export const DEFAULT_WIREPROXY_RESTART_BACKOFF_MS = 2_000;

const WG_BASE64_KEY_PATTERN = /\b[A-Za-z0-9+/]{42,43}=/g;
const WG_HEX_KEY_PATTERN = /\b[0-9a-fA-F]{64}\b/g;

/** Canonical descriptor for a single managed wireproxy SOCKS5 instance. */
export interface WireproxyInstanceSpec {
  readonly name: string;
  readonly configFile: string;
  readonly host: string;
  readonly port: number;
  readonly proxyUrl: string;
}

/**
 * The three non-LA wireproxy instances managed by Muse Station.
 * LA slots deliberately route direct through the host tunnel and are excluded here.
 */
export const DEFAULT_WIREPROXY_INSTANCES: readonly WireproxyInstanceSpec[] = [
  {
    name: 'vancouver',
    configFile: 'vancouver.conf',
    host: '127.0.0.1',
    port: 19002,
    proxyUrl: 'socks5://127.0.0.1:19002',
  },
  {
    name: 'tokyo',
    configFile: 'tokyo.conf',
    host: '127.0.0.1',
    port: 19003,
    proxyUrl: 'socks5://127.0.0.1:19003',
  },
  {
    name: 'singapore',
    configFile: 'singapore.conf',
    host: '127.0.0.1',
    port: 19004,
    proxyUrl: 'socks5://127.0.0.1:19004',
  },
];

/** Lifecycle status of a single managed wireproxy instance. */
export type WireproxyLifecycleState =
  | 'idle'
  | 'starting'
  | 'running'
  | 'external'
  | 'unhealthy'
  | 'stopped';

/** Secret-free runtime status snapshot for a single wireproxy instance. */
export interface WireproxyInstanceStatus {
  readonly name: string;
  readonly proxyUrl: string;
  readonly host: string;
  readonly port: number;
  readonly needed: boolean;
  readonly state: WireproxyLifecycleState;
  readonly healthy: boolean;
  readonly pid: number | null;
  readonly restartCount: number;
  readonly latencyMs: number | null;
  readonly lastCheckAt: string | null;
  readonly lastError: string | null;
}

/** Minimal child-process handle required by {@link WireproxyManager} for testability. */
export interface ManagedWireproxyProcess {
  readonly pid?: number;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

/** Injectable process spawner signature used by {@link WireproxyManager}. */
export type WireproxySpawnFn = (
  binaryPath: string,
  args: readonly string[],
) => ManagedWireproxyProcess;

/** Injectable SOCKS5 health probe signature used by {@link WireproxyManager}. */
export type WireproxyHealthProbeFn = (
  proxyUrl: string,
  timeoutMs: number,
) => Promise<Socks5HealthCheckResult>;

/** Configuration options accepted by {@link WireproxyManager}. */
export interface WireproxyManagerOptions {
  readonly enabled?: boolean;
  readonly binaryPath: string;
  readonly configDir: string;
  readonly instances?: readonly WireproxyInstanceSpec[];
  readonly getNeededProxyUrls?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  readonly healthCheckIntervalMs?: number;
  readonly startupTimeoutMs?: number;
  readonly probeTimeoutMs?: number;
  readonly restartBackoffMs?: number;
  readonly spawnProcess?: WireproxySpawnFn;
  readonly probeHealth?: WireproxyHealthProbeFn;
  readonly fileExists?: (filePath: string) => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly logger?: StationLogger;
  readonly redactor?: SecretRedactor;
  readonly clock?: () => Date;
}

interface RuntimeInstanceRecord {
  readonly spec: WireproxyInstanceSpec;
  needed: boolean;
  state: WireproxyLifecycleState;
  healthy: boolean;
  child: ManagedWireproxyProcess | null;
  restartCount: number;
  latencyMs: number | null;
  lastCheckAt: string | null;
  lastError: string | null;
  restartTimer: ReturnType<typeof setTimeout> | null;
  lastStartAttemptMs: number;
  inFlightEnsure: Promise<void> | null;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function defaultSpawn(binaryPath: string, args: readonly string[]): ChildProcess {
  return spawn(binaryPath, [...args], {
    windowsHide: true,
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Scrubs WireGuard key-like material and registered secrets from wireproxy log lines. */
export function scrubWireproxyLogText(
  rawText: string,
  redactor: SecretRedactor = new SecretRedactor(),
): string {
  const scrubbed = redactor
    .redactString(rawText)
    .replace(WG_BASE64_KEY_PATTERN, REDACTED_VALUE)
    .replace(WG_HEX_KEY_PATTERN, REDACTED_VALUE);
  return scrubbed.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function forceKillPidSync(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      // Ignore cleanup errors for already-exited PIDs.
    }
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Ignore ESRCH on already-exited PIDs.
  }
}

/**
 * Manages the lifecycle of the non-LA wireproxy SOCKS5 instances (Vancouver `:19002`,
 * Tokyo `:19003`, Singapore `:19004`): starts needed instances on demand, monitors each
 * SOCKS5 port on an interval, auto-restarts crashed/unhealthy processes with secret-scrubbed
 * logging, and shuts down all spawned child processes cleanly on station stop/exit.
 */
export class WireproxyManager {
  private readonly enabled: boolean;
  private readonly binaryPath: string;
  private readonly configDir: string;
  private readonly getNeededProxyUrls: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
  private readonly healthCheckIntervalMs: number;
  private readonly startupTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly restartBackoffMs: number;
  private readonly spawnProcess: WireproxySpawnFn;
  private readonly probeHealth: WireproxyHealthProbeFn;
  private readonly fileExists: (filePath: string) => boolean;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: StationLogger | undefined;
  private readonly redactor: SecretRedactor;
  private readonly clock: () => Date;
  private readonly records = new Map<string, RuntimeInstanceRecord>();

  private started = false;
  private stopping = false;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private exitHandlerRegistered = false;
  private healthCheckInFlight: Promise<void> | null = null;

  private readonly onProcessExit = (): void => {
    for (const record of this.records.values()) {
      const child = record.child;
      if (child === null) {
        continue;
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore errors during synchronous process exit cleanup.
      }
      if (child.pid !== undefined && child.exitCode === null) {
        forceKillPidSync(child.pid);
      }
    }
  };

  constructor(options: WireproxyManagerOptions) {
    this.enabled = options.enabled ?? true;
    this.binaryPath = path.resolve(options.binaryPath);
    this.configDir = path.resolve(options.configDir);
    this.getNeededProxyUrls =
      options.getNeededProxyUrls ?? (() => new Set<string>());
    this.healthCheckIntervalMs =
      options.healthCheckIntervalMs ?? DEFAULT_WIREPROXY_HEALTH_INTERVAL_MS;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_WIREPROXY_STARTUP_TIMEOUT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_WIREPROXY_PROBE_TIMEOUT_MS;
    this.restartBackoffMs = options.restartBackoffMs ?? DEFAULT_WIREPROXY_RESTART_BACKOFF_MS;
    this.spawnProcess = options.spawnProcess ?? defaultSpawn;
    this.redactor = options.redactor ?? options.logger?.redactor ?? new SecretRedactor();
    this.probeHealth =
      options.probeHealth ??
      ((proxyUrl, timeoutMs) => checkSocks5Health(proxyUrl, timeoutMs, this.redactor));
    this.fileExists = options.fileExists ?? ((filePath) => fs.existsSync(filePath));
    this.sleep = options.sleep ?? defaultSleep;
    this.logger = options.logger;
    this.clock = options.clock ?? (() => new Date());

    const specs = options.instances ?? DEFAULT_WIREPROXY_INSTANCES;
    for (const spec of specs) {
      this.records.set(spec.proxyUrl, {
        spec,
        needed: false,
        state: 'idle',
        healthy: false,
        child: null,
        restartCount: 0,
        latencyMs: null,
        lastCheckAt: null,
        lastError: null,
        restartTimer: null,
        lastStartAttemptMs: 0,
        inFlightEnsure: null,
      });
    }
  }

  /** Starts needed managed wireproxy instances and begins periodic health monitoring. */
  async start(): Promise<void> {
    if (!this.enabled || this.started) {
      return;
    }
    this.stopping = false;
    this.started = true;
    this.ensureProcessExitHook();

    await this.reconcileNeededInstances();

    this.healthTimer = setInterval(() => {
      void this.runHealthCheckCycle();
    }, this.healthCheckIntervalMs);
    this.healthTimer.unref();
  }

  /** Runs one reconciliation/health-check pass across all managed instances. */
  async runHealthCheckCycle(): Promise<void> {
    if (!this.enabled || this.stopping) {
      return;
    }
    if (this.healthCheckInFlight !== null) {
      return this.healthCheckInFlight;
    }
    this.healthCheckInFlight = this.reconcileNeededInstances().finally(() => {
      this.healthCheckInFlight = null;
    });
    return this.healthCheckInFlight;
  }

  /**
   * Ensures a managed route (`socks5://127.0.0.1:19002|19003|19004`) is checked and started
   * if needed; ignores unmanaged proxy URLs.
   */
  async ensureRouteReady(proxyUrl: string): Promise<void> {
    if (!this.enabled || this.stopping) {
      return;
    }
    const record = this.records.get(proxyUrl);
    if (record === undefined) {
      return;
    }
    record.needed = true;
    await this.ensureInstanceHealthy(record);
  }

  /** Returns secret-free status snapshots for all configured wireproxy instances. */
  getStatuses(): WireproxyInstanceStatus[] {
    return Array.from(this.records.values()).map((record) => ({
      name: record.spec.name,
      proxyUrl: record.spec.proxyUrl,
      host: record.spec.host,
      port: record.spec.port,
      needed: record.needed,
      state: record.state,
      healthy: record.healthy,
      pid: record.child?.pid ?? null,
      restartCount: record.restartCount,
      latencyMs: record.latencyMs,
      lastCheckAt: record.lastCheckAt,
      lastError: record.lastError,
    }));
  }

  /** Cleanly terminates all spawned wireproxy child processes and stops background timers. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;

    if (this.healthTimer !== null) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }

    for (const record of this.records.values()) {
      if (record.restartTimer !== null) {
        clearTimeout(record.restartTimer);
        record.restartTimer = null;
      }
    }

    if (this.healthCheckInFlight !== null) {
      await this.healthCheckInFlight.catch(() => undefined);
    }

    const stopPromises: Array<Promise<void>> = [];
    for (const record of this.records.values()) {
      stopPromises.push(this.stopInstanceChild(record));
    }
    await Promise.all(stopPromises);

    if (this.exitHandlerRegistered) {
      process.off('exit', this.onProcessExit);
      this.exitHandlerRegistered = false;
    }
  }

  private ensureProcessExitHook(): void {
    if (this.exitHandlerRegistered) {
      return;
    }
    process.once('exit', this.onProcessExit);
    this.exitHandlerRegistered = true;
  }

  private async reconcileNeededInstances(): Promise<void> {
    let neededUrls: ReadonlySet<string>;
    try {
      neededUrls = await this.getNeededProxyUrls();
    } catch (error: unknown) {
      this.logger?.warn('Failed to resolve needed wireproxy routes', {
        error: scrubWireproxyLogText(
          error instanceof Error ? error.message : String(error),
          this.redactor,
        ),
      });
      return;
    }

    const tasks: Array<Promise<void>> = [];
    for (const record of this.records.values()) {
      const shouldRun = neededUrls.has(record.spec.proxyUrl);
      record.needed = shouldRun;
      if (shouldRun) {
        tasks.push(this.ensureInstanceHealthy(record));
      } else if (record.child !== null) {
        tasks.push(this.stopInstanceChild(record));
      } else if (record.state !== 'stopped') {
        record.state = 'idle';
        record.healthy = false;
        record.latencyMs = null;
      }
    }

    await Promise.all(tasks);
  }

  private ensureInstanceHealthy(record: RuntimeInstanceRecord): Promise<void> {
    if (record.inFlightEnsure !== null) {
      return record.inFlightEnsure;
    }
    const promise = this.runEnsureInstanceHealthy(record).finally(() => {
      if (record.inFlightEnsure === promise) {
        record.inFlightEnsure = null;
      }
    });
    record.inFlightEnsure = promise;
    return promise;
  }

  private async runEnsureInstanceHealthy(record: RuntimeInstanceRecord): Promise<void> {
    if (this.stopping || !record.needed) {
      return;
    }

    const checkAt = this.clock().toISOString();
    const probe = await this.probeHealth(record.spec.proxyUrl, this.probeTimeoutMs);
    record.lastCheckAt = checkAt;

    if (probe.healthy) {
      record.healthy = true;
      record.latencyMs = Number.isFinite(probe.latencyMs) ? Math.max(0, Math.round(probe.latencyMs)) : null;
      record.lastError = null;
      record.state = record.child !== null ? 'running' : 'external';
      return;
    }

    record.latencyMs = null;

    // Port probe failed: tear down any stuck or dead owned child before respawning.
    if (record.child !== null) {
      this.logger?.warn('Managed wireproxy health check failed; restarting instance', {
        route: record.spec.name,
        proxyUrl: record.spec.proxyUrl,
        reason: scrubWireproxyLogText(probe.error ?? 'probe failed', this.redactor),
      });
      await this.stopInstanceChild(record);
    }

    const nowMs = Date.now();
    if (
      record.lastStartAttemptMs > 0 &&
      nowMs - record.lastStartAttemptMs < this.restartBackoffMs
    ) {
      record.healthy = false;
      record.state = 'unhealthy';
      record.lastError = scrubWireproxyLogText(
        probe.error ?? 'wireproxy health probe failed (cooling down before restart)',
        this.redactor,
      );
      return;
    }

    await this.startInstanceChild(record);
  }

  private async startInstanceChild(record: RuntimeInstanceRecord): Promise<void> {
    if (this.stopping) {
      return;
    }

    const confPath = path.join(this.configDir, record.spec.configFile);
    if (!this.fileExists(this.binaryPath)) {
      record.state = 'unhealthy';
      record.healthy = false;
      record.lastError = `wireproxy binary not found at ${this.binaryPath}`;
      this.logger?.warn('Cannot start wireproxy instance: binary missing', {
        route: record.spec.name,
        proxyUrl: record.spec.proxyUrl,
      });
      return;
    }
    if (!this.fileExists(confPath)) {
      record.state = 'unhealthy';
      record.healthy = false;
      record.lastError = `wireproxy config not found: ${record.spec.configFile}`;
      this.logger?.warn('Cannot start wireproxy instance: config missing', {
        route: record.spec.name,
        configFile: record.spec.configFile,
      });
      return;
    }

    record.state = 'starting';
    record.lastStartAttemptMs = Date.now();
    const isRestart = record.restartCount > 0 || record.lastCheckAt !== null;

    let child: ManagedWireproxyProcess;
    try {
      child = this.spawnProcess(this.binaryPath, ['-c', confPath, '-s']);
    } catch (error: unknown) {
      record.state = 'unhealthy';
      record.healthy = false;
      record.lastError = scrubWireproxyLogText(
        error instanceof Error ? error.message : String(error),
        this.redactor,
      );
      this.logger?.error('Failed to spawn wireproxy instance', {
        route: record.spec.name,
        error: record.lastError,
      });
      return;
    }

    if (record.child !== null) {
      await this.stopInstanceChild(record);
    }
    record.child = child;
    if (isRestart && record.lastError !== null) {
      record.restartCount += 1;
    }

    const captureOutput = (chunk: Buffer | string): void => {
      const safeLine = scrubWireproxyLogText(chunk.toString(), this.redactor);
      if (safeLine.length > 0) {
        this.logger?.debug('wireproxy output', {
          route: record.spec.name,
          message: safeLine,
        });
      }
    };
    child.stdout?.on('data', captureOutput);
    child.stderr?.on('data', captureOutput);

    child.on('error', (error: Error) => {
      if (record.child !== child) {
        return;
      }
      record.healthy = false;
      record.state = 'unhealthy';
      record.lastError = scrubWireproxyLogText(error.message, this.redactor);
      this.logger?.warn('Managed wireproxy process error', {
        route: record.spec.name,
        error: record.lastError,
      });
    });

    child.on('exit', (code, signal) => {
      if (record.child !== child) {
        return;
      }
      record.child = null;
      record.healthy = false;
      if (this.stopping || !record.needed) {
        record.state = 'stopped';
        return;
      }
      record.state = 'unhealthy';
      record.lastError = `wireproxy exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      this.logger?.warn('Managed wireproxy process exited unexpectedly; scheduling restart', {
        route: record.spec.name,
        proxyUrl: record.spec.proxyUrl,
        code,
        signal,
      });
      this.scheduleAutoRestart(record);
    });

    const deadline = Date.now() + this.startupTimeoutMs;
    while (!this.stopping && record.child === child) {
      const probe = await this.probeHealth(record.spec.proxyUrl, this.probeTimeoutMs);
      record.lastCheckAt = this.clock().toISOString();
      if (probe.healthy) {
        record.healthy = true;
        record.latencyMs = Number.isFinite(probe.latencyMs) ? Math.max(0, Math.round(probe.latencyMs)) : null;
        record.state = 'running';
        record.lastError = null;
        this.logger?.info('Managed wireproxy instance ready', {
          route: record.spec.name,
          proxyUrl: record.spec.proxyUrl,
          pid: child.pid ?? null,
        });
        return;
      }
      if (Date.now() >= deadline) {
        record.healthy = false;
        record.state = 'unhealthy';
        record.lastError = scrubWireproxyLogText(
          probe.error ?? `wireproxy did not become ready within ${this.startupTimeoutMs}ms`,
          this.redactor,
        );
        this.logger?.warn('Managed wireproxy failed readiness check after start', {
          route: record.spec.name,
          proxyUrl: record.spec.proxyUrl,
          error: record.lastError,
        });
        return;
      }
      await this.sleep(100);
    }
  }

  private scheduleAutoRestart(record: RuntimeInstanceRecord): void {
    if (this.stopping || !this.started || !record.needed || record.restartTimer !== null) {
      return;
    }
    record.restartTimer = setTimeout(() => {
      record.restartTimer = null;
      if (this.stopping || !this.started || !record.needed) {
        return;
      }
      record.restartCount += 1;
      void this.ensureInstanceHealthy(record);
    }, this.restartBackoffMs);
    record.restartTimer.unref();
  }

  private async stopInstanceChild(record: RuntimeInstanceRecord): Promise<void> {
    if (record.restartTimer !== null) {
      clearTimeout(record.restartTimer);
      record.restartTimer = null;
    }

    const child = record.child;
    record.child = null;
    record.healthy = false;
    record.state = 'stopped';

    if (child === null) {
      return;
    }

    const alreadyExited = child.exitCode !== null || child.killed;
    if (!alreadyExited) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(forceTimer);
          resolve();
        };

        child.on('exit', finish);
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
          return;
        }

        const forceTimer = setTimeout(() => {
          if (child.pid !== undefined && child.exitCode === null) {
            forceKillPidSync(child.pid);
          } else {
            try {
              child.kill('SIGKILL');
            } catch {
              // Ignore cleanup errors.
            }
          }
          finish();
        }, 1_500);
        forceTimer.unref();
      });
    }
  }
}
