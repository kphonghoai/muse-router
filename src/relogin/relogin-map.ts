import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { validationError } from '../errors/station-error.ts';
import { JsonStore } from '../storage/json-store.ts';

/** Launch mode for a mapped relogin slot in `relogin-map.json`. */
export type ReloginSlotMode = 'chrome_profile' | 'launcher' | 'manual';

/** Global default paths and shortcut settings in `relogin-map.json`. */
export interface ReloginMapDefaults {
  readonly chromeExecutable: string;
  readonly userDataDir: string;
  readonly downloadsDir: string;
  readonly cookieEditorShortcut: string;
}

/** Single account-to-Chrome-profile/route mapping entry in `relogin-map.json`. */
export interface ReloginSlotMapping {
  readonly slot: string;
  readonly accountId: string | null;
  readonly email: string | null;
  readonly mode: ReloginSlotMode;
  readonly profileDirectory: string | null;
  readonly launcherPath: string | null;
  readonly route: string;
  readonly proxyUrl: string | null;
  readonly requiresEmailCode: boolean;
  readonly manualReason: string | null;
}

/** Parsed and validated `relogin-map.json` document. */
export interface ReloginMapDocument {
  readonly version: 1;
  readonly defaults: ReloginMapDefaults;
  readonly slots: readonly ReloginSlotMapping[];
}

const DEFAULT_CHROME_EXECUTABLE = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DEFAULT_COOKIE_EDITOR_SHORTCUT = '^+k';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Expands `%VAR%` Windows-style environment variables using the provided `env` map. */
export function expandWindowsEnvVars(
  rawValue: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return rawValue.replace(/%([A-Za-z0-9_]+)%/g, (full, varName: string) => {
    const direct = env[varName];
    if (direct !== undefined && direct.length > 0) {
      return direct;
    }
    const upperKey = varName.toUpperCase();
    for (const [key, val] of Object.entries(env)) {
      if (key.toUpperCase() === upperKey && val !== undefined && val.length > 0) {
        return val;
      }
    }
    if (upperKey === 'USERPROFILE') {
      return os.homedir();
    }
    return full;
  });
}

function readOptionalTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseSlotMode(rawMode: unknown): ReloginSlotMode {
  if (rawMode === 'chrome_profile' || rawMode === 'launcher' || rawMode === 'manual') {
    return rawMode;
  }
  throw validationError(
    `Invalid relogin-map slot mode "${String(rawMode)}"; expected chrome_profile, launcher, or manual`,
  );
}

/** Parses and validates a raw JSON object loaded from `relogin-map.json`. */
export function parseReloginMapDocument(
  rawDoc: unknown,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReloginMapDocument {
  if (!isPlainRecord(rawDoc)) {
    throw validationError('relogin-map.json must be a JSON object');
  }

  const rawDefaults = isPlainRecord(rawDoc['defaults']) ? rawDoc['defaults'] : {};
  const defaultUserDataDir = path.join(
    env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local'),
    'Google',
    'Chrome',
    'User Data',
  );
  const defaultDownloadsDir = path.join(
    env['USERPROFILE'] ?? os.homedir(),
    'Downloads',
  );

  const chromeExecutable = expandWindowsEnvVars(
    readOptionalTrimmedString(rawDefaults['chromeExecutable']) ?? DEFAULT_CHROME_EXECUTABLE,
    env,
  );
  const userDataDir = expandWindowsEnvVars(
    readOptionalTrimmedString(rawDefaults['userDataDir']) ?? defaultUserDataDir,
    env,
  );
  const downloadsDir = expandWindowsEnvVars(
    readOptionalTrimmedString(rawDefaults['downloadsDir']) ?? defaultDownloadsDir,
    env,
  );
  const cookieEditorShortcut =
    readOptionalTrimmedString(rawDefaults['cookieEditorShortcut']) ??
    DEFAULT_COOKIE_EDITOR_SHORTCUT;

  const rawSlots = rawDoc['slots'];
  if (!Array.isArray(rawSlots)) {
    throw validationError('relogin-map.json field "slots" must be an array');
  }

  const slots: ReloginSlotMapping[] = [];
  for (let index = 0; index < rawSlots.length; index += 1) {
    const rawSlot = rawSlots[index];
    if (!isPlainRecord(rawSlot)) {
      throw validationError(`relogin-map.json slots[${index}] must be an object`);
    }

    const slot = readOptionalTrimmedString(rawSlot['slot']);
    if (slot === null) {
      throw validationError(`relogin-map.json slots[${index}].slot must be a non-empty string`);
    }

    const mode = parseSlotMode(rawSlot['mode']);
    const profileDirectory = readOptionalTrimmedString(rawSlot['profileDirectory']);
    const rawLauncher = readOptionalTrimmedString(rawSlot['launcherPath']);
    const launcherPath = rawLauncher !== null ? expandWindowsEnvVars(rawLauncher, env) : null;
    const route = readOptionalTrimmedString(rawSlot['route']) ?? 'la_direct';
    const proxyUrl = readOptionalTrimmedString(rawSlot['proxyUrl']);
    const accountId = readOptionalTrimmedString(rawSlot['accountId']);
    const rawEmail = readOptionalTrimmedString(rawSlot['email']);
    const email = rawEmail !== null ? rawEmail.toLowerCase() : null;
    const requiresEmailCode = rawSlot['requiresEmailCode'] === true;
    const manualReason = readOptionalTrimmedString(rawSlot['manualReason']);

    if (mode === 'chrome_profile' && profileDirectory === null) {
      throw validationError(
        `relogin-map.json slot "${slot}" with mode="chrome_profile" requires profileDirectory`,
      );
    }
    if (mode === 'launcher' && launcherPath === null) {
      throw validationError(
        `relogin-map.json slot "${slot}" with mode="launcher" requires launcherPath`,
      );
    }

    slots.push({
      slot,
      accountId,
      email,
      mode,
      profileDirectory,
      launcherPath,
      route,
      proxyUrl,
      requiresEmailCode,
      manualReason,
    });
  }

  return {
    version: 1,
    defaults: {
      chromeExecutable,
      userDataDir,
      downloadsDir,
      cookieEditorShortcut,
    },
    slots,
  };
}

/** Loads and validates `relogin-map.json` from disk, returning `null` if the file does not exist. */
export async function loadReloginMap(
  filePath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ReloginMapDocument | null> {
  let rawText: string;
  try {
    rawText = await fs.readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return null;
    }
    throw error;
  }

  const parsedJson: unknown = JSON.parse(rawText);
  return parseReloginMapDocument(parsedJson, env);
}

/** Resolves the matching slot mapping by `accountId` first, then case-insensitive `email` / `accountLabel`. */
export function findReloginSlotMapping(
  mapDoc: ReloginMapDocument,
  criteria: {
    readonly accountId: string;
    readonly email?: string | null;
    readonly accountLabel?: string;
  },
): ReloginSlotMapping | null {
  for (const slot of mapDoc.slots) {
    if (slot.accountId !== null && slot.accountId === criteria.accountId) {
      return slot;
    }
  }

  const normalizedEmail = criteria.email?.trim().toLowerCase() ?? '';
  if (normalizedEmail.length > 0) {
    for (const slot of mapDoc.slots) {
      if (slot.email !== null && slot.email === normalizedEmail) {
        return slot;
      }
    }
  }

  const normalizedLabel = criteria.accountLabel?.trim().toLowerCase() ?? '';
  if (normalizedLabel.length > 0) {
    for (const slot of mapDoc.slots) {
      if (slot.email !== null && normalizedLabel.includes(slot.email)) {
        return slot;
      }
    }
  }

  return null;
}

function createDefaultReloginMapDocument(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReloginMapDocument {
  return parseReloginMapDocument({ version: 1, defaults: {}, slots: [] }, env);
}

function isMatchingSlotEntry(
  existing: ReloginSlotMapping,
  incoming: ReloginSlotMapping,
): boolean {
  if (
    incoming.accountId !== null &&
    existing.accountId !== null &&
    existing.accountId === incoming.accountId
  ) {
    return true;
  }
  if (existing.slot.trim().toUpperCase() === incoming.slot.trim().toUpperCase()) {
    return true;
  }
  const existingEmail = existing.email?.trim().toLowerCase() ?? '';
  const incomingEmail = incoming.email?.trim().toLowerCase() ?? '';
  if (existingEmail.length > 0 && incomingEmail.length > 0 && existingEmail === incomingEmail) {
    return true;
  }
  return false;
}

/**
 * Atomically appends or updates a slot mapping in `relogin-map.json`, creating a `.bak`
 * backup of the previous file before writing and preventing duplicate `slot` or `email` entries.
 */
export async function upsertReloginMapSlot(
  filePath: string,
  slotMapping: ReloginSlotMapping,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ReloginMapDocument> {
  const resolvedPath = path.resolve(filePath);
  const store = new JsonStore<ReloginMapDocument>({
    filePath: resolvedPath,
    defaultValue: () => createDefaultReloginMapDocument(env),
  });

  // Ensure backup of existing file before mutation.
  try {
    const existingRaw = await fs.readFile(resolvedPath, 'utf8');
    const backupTmp = `${resolvedPath}.bak.tmp`;
    await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
    await fs.writeFile(backupTmp, existingRaw, 'utf8');
    await fs.rename(backupTmp, `${resolvedPath}.bak`);
  } catch (error: unknown) {
    if (
      !(
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
    ) {
      throw error;
    }
  }

  return store.mutate((rawDoc) => {
    const doc = parseReloginMapDocument(rawDoc, env);
    const normalizedEmail =
      slotMapping.email !== null ? slotMapping.email.trim().toLowerCase() : null;
    const normalizedEntry: ReloginSlotMapping = {
      slot: slotMapping.slot.trim(),
      accountId: slotMapping.accountId,
      email: normalizedEmail,
      mode: slotMapping.mode,
      profileDirectory: slotMapping.profileDirectory,
      launcherPath: slotMapping.launcherPath,
      route: slotMapping.route,
      proxyUrl: slotMapping.proxyUrl,
      requiresEmailCode: slotMapping.requiresEmailCode,
      manualReason: slotMapping.manualReason,
    };

    const matchIndex = doc.slots.findIndex((existing) =>
      isMatchingSlotEntry(existing, normalizedEntry),
    );
    const nextSlots = doc.slots.slice();
    if (matchIndex !== -1) {
      nextSlots[matchIndex] = normalizedEntry;
    } else {
      nextSlots.push(normalizedEntry);
    }

    const nextDoc: ReloginMapDocument = {
      version: 1,
      defaults: doc.defaults,
      slots: nextSlots,
    };
    return {
      nextState: nextDoc,
      result: nextDoc,
    };
  });
}
