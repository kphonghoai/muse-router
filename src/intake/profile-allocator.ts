import fs from 'node:fs/promises';
import path from 'node:path';

import type { ReloginMapDocument } from '../relogin/relogin-map.ts';
import type { IntakeRecord } from '../storage/intake-store.ts';

/**
 * Minimum Chrome profile index allocated to new Intake Wizard accounts.
 * Existing profiles 1..17 (including deleted 5 and 6) must never be reused.
 */
export const MIN_INTAKE_PROFILE_NUMBER = 18;

/** Base remote-debugging port added to the allocated Chrome profile number (`19300 + N`). */
export const PROFILE_DEBUG_PORT_BASE = 19300;

/** Canonical Chrome Web Store extension ID for Cookie Editor. */
export const COOKIE_EDITOR_EXTENSION_ID = 'ookdjilphngeeeghgngjabigmpepanpl';

const PROFILE_DIR_PATTERN = /^Profile\s+(\d+)$/i;

/** Allocated Chrome profile descriptor returned by {@link allocateChromeProfile}. */
export interface AllocatedChromeProfile {
  readonly profileNumber: number;
  readonly profileDirectory: string;
  readonly debugPort: number;
  readonly reusedExisting: boolean;
}

/** Inputs scanned by {@link allocateChromeProfile}. */
export interface AllocateChromeProfileInput {
  readonly existingProfileDirectory?: string | null;
  readonly reloginMap: ReloginMapDocument | null;
  readonly intakes: readonly IntakeRecord[];
  readonly userDataDir: string;
  readonly listDir?: (dirPath: string) => Promise<readonly string[]>;
}

/** Result of checking whether Cookie Editor extension is installed in a Chrome profile. */
export interface CookieEditorPreflightResult {
  readonly installed: boolean;
  readonly extensionDir: string;
}

/** Parses `N` from a Chrome profile directory name like `"Profile 18"`, or returns `null`. */
export function parseChromeProfileNumber(
  profileDirectory: string | null | undefined,
): number | null {
  if (typeof profileDirectory !== 'string') {
    return null;
  }
  const match = PROFILE_DIR_PATTERN.exec(profileDirectory.trim());
  if (match === null || match[1] === undefined) {
    return null;
  }
  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

/** Derives a unique deterministic remote-debugging port (`19300 + profileNumber`). */
export function deriveDebugPortFromProfileNumber(profileNumber: number): number {
  if (!Number.isInteger(profileNumber) || profileNumber <= 0) {
    throw new RangeError(`profileNumber must be a positive integer, got ${profileNumber}`);
  }
  const port = PROFILE_DEBUG_PORT_BASE + profileNumber;
  if (port > 65535) {
    throw new RangeError(`Derived debug port ${port} exceeds 65535`);
  }
  return port;
}

async function defaultListDir(dirPath: string): Promise<readonly string[]> {
  try {
    return await fs.readdir(dirPath);
  } catch (error: unknown) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return [];
    }
    throw error;
  }
}

/**
 * Allocates the next unused Chrome `"Profile N"` (`N >= 18`) by scanning `relogin-map.json`,
 * persisted `intake.json` records, and existing Chrome `User Data` folders.
 * Idempotent when `existingProfileDirectory` is already assigned on the intake record.
 */
export async function allocateChromeProfile(
  input: AllocateChromeProfileInput,
): Promise<AllocatedChromeProfile> {
  const existingNumber = parseChromeProfileNumber(input.existingProfileDirectory);
  if (existingNumber !== null) {
    return {
      profileNumber: existingNumber,
      profileDirectory: `Profile ${existingNumber}`,
      debugPort: deriveDebugPortFromProfileNumber(existingNumber),
      reusedExisting: true,
    };
  }

  const usedNumbers = new Set<number>();

  for (const slot of input.reloginMap?.slots ?? []) {
    const parsed = parseChromeProfileNumber(slot.profileDirectory);
    if (parsed !== null) {
      usedNumbers.add(parsed);
    }
  }

  for (const intake of input.intakes) {
    const parsed = parseChromeProfileNumber(intake.profileDirectory);
    if (parsed !== null) {
      usedNumbers.add(parsed);
    }
  }

  const listDir = input.listDir ?? defaultListDir;
  const userDataEntries = await listDir(input.userDataDir);
  for (const entryName of userDataEntries) {
    const parsed = parseChromeProfileNumber(entryName);
    if (parsed !== null) {
      usedNumbers.add(parsed);
    }
  }

  let candidate = MIN_INTAKE_PROFILE_NUMBER;
  while (usedNumbers.has(candidate)) {
    candidate += 1;
  }

  return {
    profileNumber: candidate,
    profileDirectory: `Profile ${candidate}`,
    debugPort: deriveDebugPortFromProfileNumber(candidate),
    reusedExisting: false,
  };
}

/**
 * Verifies whether the Cookie Editor extension (`ookdjilphngeeeghgngjabigmpepanpl`)
 * exists inside the target Chrome profile's `Extensions` directory.
 */
export async function checkCookieEditorInstalled(options: {
  readonly userDataDir: string;
  readonly profileDirectory: string;
  readonly extensionId?: string;
  readonly isDirectory?: (targetPath: string) => Promise<boolean>;
}): Promise<CookieEditorPreflightResult> {
  const extensionId = options.extensionId ?? COOKIE_EDITOR_EXTENSION_ID;
  const extensionDir = path.join(
    options.userDataDir,
    options.profileDirectory,
    'Extensions',
    extensionId,
  );

  if (options.isDirectory !== undefined) {
    const installed = await options.isDirectory(extensionDir);
    return { installed, extensionDir };
  }

  try {
    const stat = await fs.stat(extensionDir);
    return {
      installed: stat.isDirectory(),
      extensionDir,
    };
  } catch {
    return {
      installed: false,
      extensionDir,
    };
  }
}
