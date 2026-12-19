import os from 'node:os';
import path from 'node:path';

import type { LogLevel } from './logger.ts';

/** Default loopback host binding for Muse Station. */
export const DEFAULT_HOST = '127.0.0.1';

/** Default HTTP listen port for Muse Station. */
export const DEFAULT_PORT = 18610;

/** Default 30-minute keep-alive interval in milliseconds. */
export const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 30 * 60 * 1000;

/** Default maximum JSON request body size (1 MB). */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

/** Default maximum bulk-import request body size (5 MB). */
export const DEFAULT_MAX_BULK_BODY_BYTES = 5 * 1024 * 1024;

/** Default GeoIP probe endpoint URL used for proxy connectivity tests. */
export const DEFAULT_PROBE_URL = 'http://ipwho.is/';

/** Default per-proxy connectivity test timeout in milliseconds (10 seconds). */
export const DEFAULT_PROXY_TEST_TIMEOUT_MS = 10_000;

/** Default maximum concurrent proxy probes during `test-all` execution. */
export const DEFAULT_PROXY_TEST_CONCURRENCY = 4;

/** Default Muse upstream base URL (always overridden to local mock server in tests). */
export const DEFAULT_MUSE_BASE_URL = 'https://muse.ai';

/** Default Muse Hatch Noise WebSocket endpoint URL. */
export const DEFAULT_MUSE_NOISE_BASE_URL = 'wss://hatch.metaaivm.com/v1/noise';

/** Default timeout in milliseconds for Muse upstream HTTP/RPC control requests (60 seconds). */
export const DEFAULT_UPSTREAM_REQUEST_TIMEOUT_MS = 60_000;

/** Default end-to-end timeout in milliseconds for Muse chat completions (180 seconds). */
export const DEFAULT_UPSTREAM_CHAT_TIMEOUT_MS = 180_000;

/** Default end-to-end timeout in milliseconds for Muse image generation (180 seconds). */
export const DEFAULT_UPSTREAM_IMAGE_TIMEOUT_MS = 180_000;

/** Default no-media grace window in milliseconds for Muse image generation (120 seconds). */
export const DEFAULT_UPSTREAM_IMAGE_NO_MEDIA_GRACE_MS = 120_000;

/** Default end-to-end timeout in milliseconds for Muse video generation (2600 seconds). */
export const DEFAULT_UPSTREAM_VIDEO_TIMEOUT_MS = 2_600_000;

/** Default no-media grace window in milliseconds for Muse video generation (2000 seconds). */
export const DEFAULT_UPSTREAM_VIDEO_NO_MEDIA_GRACE_MS = 2_000_000;

/** Default wireproxy periodic health-check interval in milliseconds (15 seconds). */
export const DEFAULT_WIREPROXY_HEALTH_CHECK_INTERVAL_MS = 15_000;

/** Default timeout in milliseconds for Muse upstream keep-alive session pings (10 seconds). */
export const DEFAULT_UPSTREAM_PING_TIMEOUT_MS = 10_000;

/** Default poll interval in milliseconds during diagnostic video tests (2 seconds). */
export const DEFAULT_VIDEO_TEST_POLL_INTERVAL_MS = 2_000;

/** Default total timeout in milliseconds during diagnostic video tests (120 seconds). */
export const DEFAULT_VIDEO_TEST_TIMEOUT_MS = 120_000;

/** Default Chrome CDP HTTP endpoint (`null` = unconfigured / degraded mode). */
export const DEFAULT_CDP_ENDPOINT: string | null = null;

/** Default Chrome CDP status probe timeout in milliseconds (1.5 seconds). */
export const DEFAULT_CDP_PROBE_TIMEOUT_MS = 1_500;

/** Default local Nano Banana (Gemini web) bridge URL on port 8200. */
export const DEFAULT_NANO_BANANA_BRIDGE_URL = 'http://127.0.0.1:8200';

/** Default end-to-end timeout in milliseconds for Nano Banana image generation (10 minutes). */
export const DEFAULT_NANO_BANANA_TIMEOUT_MS = 600_000;

/** Default health-probe timeout in milliseconds for the Nano Banana bridge (2 seconds). */
export const DEFAULT_NANO_BANANA_HEALTH_TIMEOUT_MS = 2_000;

/** Default bounded wait timeout in milliseconds for Station restart drain (10 minutes). */
export const DEFAULT_RESTART_DRAIN_TIMEOUT_MS = 10 * 60 * 1000;

/** Default periodic watchdog scan interval in milliseconds for auto-relogin (1 minute). */
export const DEFAULT_RELOGIN_WATCHDOG_INTERVAL_MS = 60_000;

/** Default cooldown in milliseconds before the watchdog retries a failed relogin job (15 minutes). */
export const DEFAULT_RELOGIN_FAILED_COOLDOWN_MS = 15 * 60 * 1000;

/** Default Windows HandsDaemon IPC directory for GUI automation. */
export const DEFAULT_HANDS_DIR = 'C:\\temp\\hands';

const LOG_LEVEL_MAP: Readonly<Record<string, LogLevel>> = {
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  error: 'error',
  silent: 'silent',
};

/** Typed runtime configuration for Muse Station. */
export interface StationConfig {
  readonly host: string;
  readonly port: number;
  readonly workspaceRoot: string;
  readonly storageDir: string;
  readonly keepAliveIntervalMs: number;
  readonly logLevel: LogLevel;
  readonly maxBodyBytes: number;
  readonly maxBulkBodyBytes: number;
  readonly probeUrl: string;
  readonly proxyTestTimeoutMs: number;
  readonly proxyTestConcurrency: number;
  readonly museBaseUrl: string;
  readonly museNoiseBaseUrl: string | null;
  readonly upstreamRequestTimeoutMs: number;
  readonly upstreamChatTimeoutMs: number;
  readonly upstreamImageTimeoutMs: number;
  readonly imageNoMediaGraceMs: number;
  readonly upstreamVideoTimeoutMs: number;
  readonly videoNoMediaGraceMs: number;
  readonly upstreamPingTimeoutMs: number;
  readonly videoTestPollIntervalMs: number;
  readonly videoTestTimeoutMs: number;
  readonly cdpEndpoint: string | null;
  readonly cdpProbeTimeoutMs: number;
  readonly nanoBananaBridgeUrl: string;
  readonly nanoBananaTimeoutMs: number;
  readonly nanoBananaHealthTimeoutMs: number;
  readonly wireproxyEnabled: boolean;
  readonly wireproxyBinPath: string;
  readonly wireproxyConfigDir: string;
  readonly wireproxyHealthIntervalMs: number;
  readonly restartDrainTimeoutMs: number;
  readonly reloginEnabled: boolean;
  readonly reloginWatchdogEnabled: boolean;
  readonly reloginWatchdogIntervalMs: number;
  readonly reloginFailedCooldownMs: number;
  readonly reloginMapPath: string;
  readonly handsDir: string;
  readonly downloadsDir: string | null;
  readonly tzRouteDir: string;
  readonly chromeUserDataDir: string;
}

/** Programmatic configuration overrides applied above environment variables and defaults. */
export type StationConfigOverrides = Partial<Omit<StationConfig, 'workspaceRoot'>>;

/** Options accepted by {@link loadConfig}. */
export interface LoadConfigOptions {
  readonly workspaceRoot?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly overrides?: StationConfigOverrides;
}

/** Error raised when station configuration fails validation or violates workspace boundaries. */
export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

/**
 * Resolves a target path relative to `workspaceRoot` and ensures it stays
 * strictly contained within `workspaceRoot`.
 */
export function assertPathWithinWorkspace(workspaceRoot: string, targetPath: string): string {
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedTarget = path.resolve(resolvedRoot, targetPath);
  const relativePath = path.relative(resolvedRoot, resolvedTarget);

  if (
    relativePath === '..' ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  ) {
    throw new ConfigValidationError(
      `Configured path "${targetPath}" escapes the Muse Station workspace root`,
    );
  }

  return resolvedTarget;
}

function parseIntegerEnv(name: string, rawValue: string): number {
  const trimmed = rawValue.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new ConfigValidationError(`Environment variable ${name} must be an integer`);
  }
  return Number.parseInt(trimmed, 10);
}

function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigValidationError(`Port must be an integer between 0 and 65535, got ${port}`);
  }
  return port;
}

function validatePositiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigValidationError(`${name} must be a positive integer, got ${value}`);
  }
  return value;
}

function validateLogLevel(value: string): LogLevel {
  const normalized = LOG_LEVEL_MAP[value.trim().toLowerCase()];
  if (normalized === undefined) {
    throw new ConfigValidationError(
      `Invalid log level "${value}". Expected one of: debug, info, warn, error, silent`,
    );
  }
  return normalized;
}

function validateHttpUrl(name: string, rawValue: string, stripTrailingSlash: boolean): string {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    throw new ConfigValidationError(`${name} must be a non-empty http:// or https:// URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ConfigValidationError(`Invalid ${name} "${trimmed}". Expected a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigValidationError(
      `Invalid ${name} "${trimmed}". Only http:// and https:// protocols are supported`,
    );
  }
  return stripTrailingSlash ? trimmed.replace(/\/+$/, '') : trimmed;
}

function validateOptionalHttpUrl(name: string, rawValue: string | null | undefined): string | null {
  if (rawValue === null || rawValue === undefined) {
    return null;
  }
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return validateHttpUrl(name, trimmed, true);
}

function validateOptionalWsUrl(name: string, rawValue: string | null | undefined): string | null {
  if (rawValue === null || rawValue === undefined) {
    return null;
  }
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ConfigValidationError(`Invalid ${name} "${trimmed}". Expected a valid URL`);
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new ConfigValidationError(
      `Invalid ${name} "${trimmed}". Only ws:// and wss:// protocols are supported`,
    );
  }
  return trimmed.replace(/\/+$/, '');
}

function resolveBooleanOption(
  name: string,
  envKey: string,
  overrideValue: boolean | undefined,
  env: Readonly<Record<string, string | undefined>>,
  defaultValue: boolean,
): boolean {
  if (overrideValue !== undefined) {
    return overrideValue;
  }
  const envRaw = env[envKey];
  if (envRaw === undefined || envRaw.trim().length === 0) {
    return defaultValue;
  }
  const normalized = envRaw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  throw new ConfigValidationError(`Environment variable ${envKey} (${name}) must be a boolean`);
}

function resolvePositiveIntOption(
  name: string,
  envKey: string,
  overrideValue: number | undefined,
  env: Readonly<Record<string, string | undefined>>,
  defaultValue: number,
): number {
  const envRaw = env[envKey];
  const rawValue =
    overrideValue !== undefined
      ? overrideValue
      : envRaw !== undefined && envRaw.trim().length > 0
        ? parseIntegerEnv(envKey, envRaw)
        : defaultValue;
  return validatePositiveInteger(name, rawValue);
}

/**
 * Loads and validates Muse Station configuration from defaults, environment variables,
 * and optional programmatic overrides.
 */
export function loadConfig(options: LoadConfigOptions = {}): StationConfig {
  const workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
  const env = options.env ?? process.env;
  const overrides = options.overrides ?? {};

  const rawHost = overrides.host ?? env['MUSE_STATION_HOST'] ?? DEFAULT_HOST;
  const host = rawHost.trim();
  if (host.length === 0) {
    throw new ConfigValidationError('Host must be a non-empty string');
  }

  const rawPort =
    overrides.port !== undefined
      ? overrides.port
      : env['MUSE_STATION_PORT'] !== undefined && env['MUSE_STATION_PORT'].trim().length > 0
        ? parseIntegerEnv('MUSE_STATION_PORT', env['MUSE_STATION_PORT'])
        : DEFAULT_PORT;
  const port = validatePort(rawPort);

  const rawStorageDir =
    overrides.storageDir ?? env['MUSE_STATION_STORAGE_DIR'] ?? path.join(workspaceRoot, 'storage');
  const storageDir = assertPathWithinWorkspace(workspaceRoot, rawStorageDir);

  const keepAliveIntervalMs = resolvePositiveIntOption(
    'keepAliveIntervalMs',
    'MUSE_STATION_KEEP_ALIVE_INTERVAL_MS',
    overrides.keepAliveIntervalMs,
    env,
    DEFAULT_KEEP_ALIVE_INTERVAL_MS,
  );

  const rawLogLevel = overrides.logLevel ?? env['MUSE_STATION_LOG_LEVEL'] ?? 'info';
  const logLevel = validateLogLevel(rawLogLevel);

  const maxBodyBytes = validatePositiveInteger(
    'maxBodyBytes',
    overrides.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
  );
  const maxBulkBodyBytes = validatePositiveInteger(
    'maxBulkBodyBytes',
    overrides.maxBulkBodyBytes ?? DEFAULT_MAX_BULK_BODY_BYTES,
  );

  const rawProbeUrl = overrides.probeUrl ?? env['MUSE_STATION_PROBE_URL'] ?? DEFAULT_PROBE_URL;
  const probeUrl = validateHttpUrl('probeUrl', rawProbeUrl, false);

  const proxyTestTimeoutMs = resolvePositiveIntOption(
    'proxyTestTimeoutMs',
    'MUSE_STATION_PROXY_TEST_TIMEOUT_MS',
    overrides.proxyTestTimeoutMs,
    env,
    DEFAULT_PROXY_TEST_TIMEOUT_MS,
  );

  const proxyTestConcurrency = resolvePositiveIntOption(
    'proxyTestConcurrency',
    'MUSE_STATION_PROXY_TEST_CONCURRENCY',
    overrides.proxyTestConcurrency,
    env,
    DEFAULT_PROXY_TEST_CONCURRENCY,
  );

  const rawMuseBaseUrl =
    overrides.museBaseUrl ?? env['MUSE_STATION_MUSE_BASE_URL'] ?? DEFAULT_MUSE_BASE_URL;
  const museBaseUrl = validateHttpUrl('museBaseUrl', rawMuseBaseUrl, true);

  const rawMuseNoiseBaseUrl =
    overrides.museNoiseBaseUrl !== undefined
      ? overrides.museNoiseBaseUrl
      : (env['MUSE_STATION_MUSE_NOISE_BASE_URL'] ?? null);
  const museNoiseBaseUrl = validateOptionalWsUrl('museNoiseBaseUrl', rawMuseNoiseBaseUrl);

  const upstreamRequestTimeoutMs = resolvePositiveIntOption(
    'upstreamRequestTimeoutMs',
    'MUSE_STATION_UPSTREAM_REQUEST_TIMEOUT_MS',
    overrides.upstreamRequestTimeoutMs,
    env,
    DEFAULT_UPSTREAM_REQUEST_TIMEOUT_MS,
  );

  const upstreamChatTimeoutMs = resolvePositiveIntOption(
    'upstreamChatTimeoutMs',
    'MUSE_STATION_UPSTREAM_CHAT_TIMEOUT_MS',
    overrides.upstreamChatTimeoutMs,
    env,
    DEFAULT_UPSTREAM_CHAT_TIMEOUT_MS,
  );

  const upstreamImageTimeoutMs = resolvePositiveIntOption(
    'upstreamImageTimeoutMs',
    'MUSE_STATION_UPSTREAM_IMAGE_TIMEOUT_MS',
    overrides.upstreamImageTimeoutMs,
    env,
    DEFAULT_UPSTREAM_IMAGE_TIMEOUT_MS,
  );

  const imageNoMediaGraceMs = resolvePositiveIntOption(
    'imageNoMediaGraceMs',
    'MUSE_STATION_IMAGE_NO_MEDIA_GRACE_MS',
    overrides.imageNoMediaGraceMs,
    env,
    DEFAULT_UPSTREAM_IMAGE_NO_MEDIA_GRACE_MS,
  );

  const upstreamVideoTimeoutMs = resolvePositiveIntOption(
    'upstreamVideoTimeoutMs',
    'MUSE_STATION_UPSTREAM_VIDEO_TIMEOUT_MS',
    overrides.upstreamVideoTimeoutMs,
    env,
    DEFAULT_UPSTREAM_VIDEO_TIMEOUT_MS,
  );

  const videoNoMediaGraceMs = resolvePositiveIntOption(
    'videoNoMediaGraceMs',
    'MUSE_STATION_VIDEO_NO_MEDIA_GRACE_MS',
    overrides.videoNoMediaGraceMs,
    env,
    DEFAULT_UPSTREAM_VIDEO_NO_MEDIA_GRACE_MS,
  );

  const upstreamPingTimeoutMs = resolvePositiveIntOption(
    'upstreamPingTimeoutMs',
    'MUSE_STATION_UPSTREAM_PING_TIMEOUT_MS',
    overrides.upstreamPingTimeoutMs,
    env,
    DEFAULT_UPSTREAM_PING_TIMEOUT_MS,
  );

  const videoTestPollIntervalMs = resolvePositiveIntOption(
    'videoTestPollIntervalMs',
    'MUSE_STATION_VIDEO_TEST_POLL_INTERVAL_MS',
    overrides.videoTestPollIntervalMs,
    env,
    DEFAULT_VIDEO_TEST_POLL_INTERVAL_MS,
  );

  const videoTestTimeoutMs = resolvePositiveIntOption(
    'videoTestTimeoutMs',
    'MUSE_STATION_VIDEO_TEST_TIMEOUT_MS',
    overrides.videoTestTimeoutMs,
    env,
    DEFAULT_VIDEO_TEST_TIMEOUT_MS,
  );

  const rawCdpEndpoint =
    overrides.cdpEndpoint !== undefined
      ? overrides.cdpEndpoint
      : (env['MUSE_STATION_CDP_ENDPOINT'] ?? DEFAULT_CDP_ENDPOINT);
  const cdpEndpoint = validateOptionalHttpUrl('cdpEndpoint', rawCdpEndpoint);

  const cdpProbeTimeoutMs = resolvePositiveIntOption(
    'cdpProbeTimeoutMs',
    'MUSE_STATION_CDP_PROBE_TIMEOUT_MS',
    overrides.cdpProbeTimeoutMs,
    env,
    DEFAULT_CDP_PROBE_TIMEOUT_MS,
  );

  const rawNanoBananaBridgeUrl =
    overrides.nanoBananaBridgeUrl ??
    env['MUSE_STATION_NANO_BANANA_URL'] ??
    DEFAULT_NANO_BANANA_BRIDGE_URL;
  const nanoBananaBridgeUrl = validateHttpUrl(
    'nanoBananaBridgeUrl',
    rawNanoBananaBridgeUrl,
    true,
  );

  const nanoBananaTimeoutMs = resolvePositiveIntOption(
    'nanoBananaTimeoutMs',
    'MUSE_STATION_NANO_BANANA_TIMEOUT_MS',
    overrides.nanoBananaTimeoutMs,
    env,
    DEFAULT_NANO_BANANA_TIMEOUT_MS,
  );

  const nanoBananaHealthTimeoutMs = resolvePositiveIntOption(
    'nanoBananaHealthTimeoutMs',
    'MUSE_STATION_NANO_BANANA_HEALTH_TIMEOUT_MS',
    overrides.nanoBananaHealthTimeoutMs,
    env,
    DEFAULT_NANO_BANANA_HEALTH_TIMEOUT_MS,
  );

  const wireproxyEnabled = resolveBooleanOption(
    'wireproxyEnabled',
    'MUSE_STATION_WIREPROXY_ENABLED',
    overrides.wireproxyEnabled,
    env,
    true,
  );

  const defaultWireproxyDir = path.resolve(workspaceRoot, '..', 'tools', 'wireproxy');
  const wireproxyConfigDir = path.resolve(
    overrides.wireproxyConfigDir ??
      (env['MUSE_STATION_WIREPROXY_CONFIG_DIR'] !== undefined &&
      env['MUSE_STATION_WIREPROXY_CONFIG_DIR'].trim().length > 0
        ? env['MUSE_STATION_WIREPROXY_CONFIG_DIR'].trim()
        : defaultWireproxyDir),
  );
  const wireproxyBinPath = path.resolve(
    overrides.wireproxyBinPath ??
      (env['MUSE_STATION_WIREPROXY_BIN'] !== undefined &&
      env['MUSE_STATION_WIREPROXY_BIN'].trim().length > 0
        ? env['MUSE_STATION_WIREPROXY_BIN'].trim()
        : path.join(wireproxyConfigDir, 'wireproxy.exe')),
  );
  const wireproxyHealthIntervalMs = resolvePositiveIntOption(
    'wireproxyHealthIntervalMs',
    'MUSE_STATION_WIREPROXY_HEALTH_INTERVAL_MS',
    overrides.wireproxyHealthIntervalMs,
    env,
    DEFAULT_WIREPROXY_HEALTH_CHECK_INTERVAL_MS,
  );

  const restartDrainTimeoutMs = resolvePositiveIntOption(
    'restartDrainTimeoutMs',
    'MUSE_STATION_RESTART_DRAIN_TIMEOUT_MS',
    overrides.restartDrainTimeoutMs,
    env,
    DEFAULT_RESTART_DRAIN_TIMEOUT_MS,
  );

  const reloginEnabled = resolveBooleanOption(
    'reloginEnabled',
    'MUSE_STATION_RELOGIN_ENABLED',
    overrides.reloginEnabled,
    env,
    true,
  );

  const reloginWatchdogEnabled = resolveBooleanOption(
    'reloginWatchdogEnabled',
    'MUSE_STATION_RELOGIN_WATCHDOG_ENABLED',
    overrides.reloginWatchdogEnabled,
    env,
    true,
  );

  const reloginWatchdogIntervalMs = resolvePositiveIntOption(
    'reloginWatchdogIntervalMs',
    'MUSE_STATION_RELOGIN_WATCHDOG_INTERVAL_MS',
    overrides.reloginWatchdogIntervalMs,
    env,
    DEFAULT_RELOGIN_WATCHDOG_INTERVAL_MS,
  );

  const reloginFailedCooldownMs = resolvePositiveIntOption(
    'reloginFailedCooldownMs',
    'MUSE_STATION_RELOGIN_FAILED_COOLDOWN_MS',
    overrides.reloginFailedCooldownMs,
    env,
    DEFAULT_RELOGIN_FAILED_COOLDOWN_MS,
  );

  const rawReloginMapPath =
    overrides.reloginMapPath ??
    env['MUSE_STATION_RELOGIN_MAP_PATH'] ??
    path.join(storageDir, 'relogin-map.json');
  const reloginMapPath = assertPathWithinWorkspace(workspaceRoot, rawReloginMapPath);

  const rawHandsDir =
    overrides.handsDir ??
    (env['MUSE_STATION_HANDS_DIR'] !== undefined && env['MUSE_STATION_HANDS_DIR'].trim().length > 0
      ? env['MUSE_STATION_HANDS_DIR'].trim()
      : DEFAULT_HANDS_DIR);
  const handsDir = path.resolve(rawHandsDir);

  const rawDownloadsDir =
    overrides.downloadsDir !== undefined
      ? overrides.downloadsDir
      : env['MUSE_STATION_DOWNLOADS_DIR'] !== undefined &&
          env['MUSE_STATION_DOWNLOADS_DIR'].trim().length > 0
        ? env['MUSE_STATION_DOWNLOADS_DIR'].trim()
        : null;
  const downloadsDir = rawDownloadsDir !== null ? path.resolve(rawDownloadsDir) : null;

  const defaultTzRouteDir = path.resolve(workspaceRoot, '..', 'tools', 'tz-route');
  const tzRouteDir = path.resolve(
    overrides.tzRouteDir ??
      (env['MUSE_STATION_TZ_ROUTE_DIR'] !== undefined &&
      env['MUSE_STATION_TZ_ROUTE_DIR'].trim().length > 0
        ? env['MUSE_STATION_TZ_ROUTE_DIR'].trim()
        : defaultTzRouteDir),
  );

  const defaultChromeUserDataDir = path.join(
    env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local'),
    'Google',
    'Chrome',
    'User Data',
  );
  const chromeUserDataDir = path.resolve(
    overrides.chromeUserDataDir ??
      (env['MUSE_STATION_CHROME_USER_DATA_DIR'] !== undefined &&
      env['MUSE_STATION_CHROME_USER_DATA_DIR'].trim().length > 0
        ? env['MUSE_STATION_CHROME_USER_DATA_DIR'].trim()
        : defaultChromeUserDataDir),
  );

  return {
    host,
    port,
    workspaceRoot,
    storageDir,
    keepAliveIntervalMs,
    logLevel,
    maxBodyBytes,
    maxBulkBodyBytes,
    probeUrl,
    proxyTestTimeoutMs,
    proxyTestConcurrency,
    museBaseUrl,
    museNoiseBaseUrl,
    upstreamRequestTimeoutMs,
    upstreamChatTimeoutMs,
    upstreamImageTimeoutMs,
    imageNoMediaGraceMs,
    upstreamVideoTimeoutMs,
    videoNoMediaGraceMs,
    upstreamPingTimeoutMs,
    videoTestPollIntervalMs,
    videoTestTimeoutMs,
    cdpEndpoint,
    cdpProbeTimeoutMs,
    nanoBananaBridgeUrl,
    nanoBananaTimeoutMs,
    nanoBananaHealthTimeoutMs,
    wireproxyEnabled,
    wireproxyBinPath,
    wireproxyConfigDir,
    wireproxyHealthIntervalMs,
    restartDrainTimeoutMs,
    reloginEnabled,
    reloginWatchdogEnabled,
    reloginWatchdogIntervalMs,
    reloginFailedCooldownMs,
    reloginMapPath,
    handsDir,
    downloadsDir,
    tzRouteDir,
    chromeUserDataDir,
  };
}
