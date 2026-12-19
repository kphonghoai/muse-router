import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { ProtonRouteId } from '../storage/intake-store.ts';
import { getProtonRouteDefinition } from './route-allocator.ts';

const DEFAULT_CHROME_EXE = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

/** Route-specific Chrome launcher and timezone metadata. */
export interface RouteLauncherSpec {
  readonly route: ProtonRouteId;
  readonly routeLabel: string;
  readonly mode: 'chrome_profile' | 'launcher';
  readonly proxyUrl: string | null;
  readonly timezone: string;
}

/** Generated launcher & execution plan returned by {@link ensureIntakeLauncher}. */
export interface IntakeLauncherPlan {
  readonly route: ProtonRouteId;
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

/** Input options accepted by {@link ensureIntakeLauncher}. */
export interface EnsureIntakeLauncherInput {
  readonly slot: string;
  readonly route: ProtonRouteId;
  readonly profileDirectory: string;
  readonly profileNumber: number;
  readonly debugPort: number;
  readonly tzRouteDir: string;
  readonly chromeExecutable?: string;
  readonly userDataLinkPath?: string;
  readonly tzWatcherPath?: string;
}

const ROUTE_TIMEZONE_MAP: Readonly<Record<ProtonRouteId, string>> = {
  direct: 'America/Los_Angeles',
  vancouver: 'America/Vancouver',
  tokyo: 'Asia/Tokyo',
  singapore: 'Asia/Singapore',
};

/** Returns the mode, SOCKS5 proxy URL, and timezone for a Proton route. */
export function getRouteLauncherSpec(route: ProtonRouteId): RouteLauncherSpec {
  const def = getProtonRouteDefinition(route);
  if (route === 'direct') {
    return {
      route,
      routeLabel: def.label,
      mode: 'chrome_profile',
      proxyUrl: null,
      timezone: ROUTE_TIMEZONE_MAP.direct,
    };
  }
  return {
    route,
    routeLabel: def.label,
    mode: 'launcher',
    proxyUrl: def.proxyUrl,
    timezone: ROUTE_TIMEZONE_MAP[route],
  };
}

/** Formats the canonical batch filename `launch-<SLOT>-<route>.bat`. */
export function buildRouteLauncherFilename(slot: string, route: ProtonRouteId): string {
  const safeSlot = slot.trim().toUpperCase().replace(/[^A-Z0-9_-]+/g, '');
  return `launch-${safeSlot}-${route}.bat`;
}

/**
 * Renders the Windows `.bat` launcher script matching `C:\xuongfilm\tools\tz-route\launch-MUSE06-tokyo.bat`
 * (junction `userdata-link`, allocated profile, unique debug port, route SOCKS5 proxy, and `tz-watcher.js`).
 */
export function renderRouteLauncherBatchContent(input: {
  readonly slot: string;
  readonly route: Exclude<ProtonRouteId, 'direct'>;
  readonly profileDirectory: string;
  readonly debugPort: number;
  readonly proxyUrl: string;
  readonly timezone: string;
  readonly chromeExecutable: string;
  readonly userDataLinkPath: string;
  readonly tzWatcherPath: string;
}): string {
  const safeSlot = input.slot.trim().toUpperCase();
  const lines = [
    '@echo off',
    `rem Launch ${safeSlot}-${input.route} with route timezone ${input.timezone} (junction user-data-dir so Chrome allows debug port)`,
    `start "" "${input.chromeExecutable}" --user-data-dir="${input.userDataLinkPath}" --profile-directory="${input.profileDirectory}" --remote-debugging-port=${input.debugPort} --proxy-server=${input.proxyUrl}`,
    `start /min "" node "${input.tzWatcherPath}" ${input.debugPort} ${input.timezone}`,
    '',
  ];
  return lines.join('\r\n');
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const handle = await fs.open(tmpPath, 'w');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tmpPath, filePath);
  } catch (error: unknown) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Builds the route launcher plan and, for non-direct routes, atomically writes
 * `launch-<SLOT>-<route>.bat` inside `tzRouteDir`. For `direct`, uses `chrome_profile`
 * mode and creates no launcher file.
 */
export async function ensureIntakeLauncher(
  input: EnsureIntakeLauncherInput,
): Promise<IntakeLauncherPlan> {
  const spec = getRouteLauncherSpec(input.route);
  if (input.route === 'direct' || spec.mode === 'chrome_profile' || spec.proxyUrl === null) {
    return {
      route: input.route,
      routeLabel: spec.routeLabel,
      mode: 'chrome_profile',
      proxyUrl: null,
      timezone: spec.timezone,
      profileDirectory: input.profileDirectory,
      profileNumber: input.profileNumber,
      debugPort: input.debugPort,
      launcherPath: null,
      content: null,
    };
  }

  const chromeExecutable = input.chromeExecutable ?? DEFAULT_CHROME_EXE;
  const userDataLinkPath = input.userDataLinkPath ?? path.join(input.tzRouteDir, 'userdata-link');
  const tzWatcherPath = input.tzWatcherPath ?? path.join(input.tzRouteDir, 'tz-watcher.js');
  const launcherPath = path.join(
    input.tzRouteDir,
    buildRouteLauncherFilename(input.slot, input.route),
  );
  const content = renderRouteLauncherBatchContent({
    slot: input.slot,
    route: input.route,
    profileDirectory: input.profileDirectory,
    debugPort: input.debugPort,
    proxyUrl: spec.proxyUrl,
    timezone: spec.timezone,
    chromeExecutable,
    userDataLinkPath,
    tzWatcherPath,
  });

  await writeTextAtomic(launcherPath, content);

  return {
    route: input.route,
    routeLabel: spec.routeLabel,
    mode: 'launcher',
    proxyUrl: spec.proxyUrl,
    timezone: spec.timezone,
    profileDirectory: input.profileDirectory,
    profileNumber: input.profileNumber,
    debugPort: input.debugPort,
    launcherPath,
    content,
  };
}
