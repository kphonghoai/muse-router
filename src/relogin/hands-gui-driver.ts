import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

import type { StationLogger } from '../logger.ts';
import { checkSocks5Health } from '../proxy/socks5-client.ts';
import { parseCookieExportContent } from './cookie-export-parser.ts';
import type { ReloginExecutionContext, ReloginExecutionOutcome, ReloginExecutor } from './relogin-service.ts';

const DEFAULT_HANDS_ALIVE_MAX_AGE_MS = 20_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 90_000;
const DEFAULT_POLL_INTERVAL_MS = 150;
const DEFAULT_COOKIE_FILE_GLOB = 'muse.ai_*';
const MAX_WINDOW_TOKEN_LENGTH = 40;
const CHROME_WINDOW_TITLE_SUFFIX = /\s+-\s+Google Chrome$/i;
const UNSAFE_TITLE_TOKEN_CHAR = /[&%?=#]/;

/** Single parsed UI Automation element returned by `hands.py` `uia_query` step. */
export interface UiaElementInfo {
  readonly controlType: string;
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
}

/** Parsed result returned by a single HandsDaemon command execution. */
export interface HandsCommandResult {
  readonly rawText: string;
  readonly ok: boolean;
  readonly abortReason: string | null;
  readonly windowTitle: string | null;
  readonly windowRect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  readonly uiaElements: readonly UiaElementInfo[];
  readonly downloadedFileName: string | null;
}

/** Command payload written to `C:\temp\hands\inbox\cmd-<id>.json`. */
export interface HandsCommandPayload {
  readonly ahk?: string;
  readonly seq?: ReadonlyArray<Record<string, unknown>>;
  readonly grab?: boolean;
  readonly timeout_s?: number;
}

/** Transport abstraction over HandsDaemon IPC (`inbox`/`outbox`), mockable in unit tests. */
export interface HandsTransport {
  checkAlive(): Promise<{ readonly alive: boolean; readonly reason?: string }>;
  runCommand(
    commandId: string,
    payload: HandsCommandPayload,
    timeoutMs?: number,
  ): Promise<HandsCommandResult>;
}

/** SOCKS5 proxy health checker signature injected into {@link HandsGuiReloginExecutor}. */
export type ProxyHealthCheckFn = (proxyUrl: string, timeoutMs: number) => Promise<boolean>;

/** File-system helpers injected into {@link HandsGuiReloginExecutor} for deterministic tests. */
export interface ReloginFileOps {
  exists(filePath: string): Promise<boolean>;
  readText(filePath: string): Promise<string>;
  removeFile(filePath: string): Promise<void>;
  listDir(dirPath: string): Promise<readonly string[]>;
}

/** Construction options accepted by {@link HandsDaemonTransport}. */
export interface HandsDaemonTransportOptions {
  readonly handsDir: string;
  readonly aliveMaxAgeMs?: number;
  readonly pollIntervalMs?: number;
  readonly clock?: () => number;
}

/** Construction options accepted by {@link HandsGuiReloginExecutor}. */
export interface HandsGuiReloginExecutorOptions {
  readonly museBaseUrl: string;
  readonly handsTransport: HandsTransport;
  readonly defaultDownloadsDir: string;
  readonly checkProxyHealth?: ProxyHealthCheckFn;
  readonly fileOps?: ReloginFileOps;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly logger?: StationLogger;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function defaultFileOps(): ReloginFileOps {
  return {
    async exists(filePath: string): Promise<boolean> {
      try {
        await fs.access(filePath);
        return true;
      } catch {
        return false;
      }
    },
    readText(filePath: string): Promise<string> {
      return fs.readFile(filePath, 'utf8');
    },
    async removeFile(filePath: string): Promise<void> {
      await fs.rm(filePath, { force: true });
    },
    async listDir(dirPath: string): Promise<readonly string[]> {
      try {
        return await fs.readdir(dirPath);
      } catch {
        return [];
      }
    },
  };
}

function parseRectTuple(rawRect: string): {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
} | null {
  const parts = rawRect.trim().split(',');
  if (parts.length !== 4) {
    return null;
  }
  const x = Number.parseInt(parts[0] ?? '', 10);
  const y = Number.parseInt(parts[1] ?? '', 10);
  const width = Number.parseInt(parts[2] ?? '', 10);
  const height = Number.parseInt(parts[3] ?? '', 10);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  return { x, y, width, height };
}

/** Parses `result-<id>.txt` lines produced by `hands.py` into a structured {@link HandsCommandResult}. */
export function parseHandsResultText(rawText: string): HandsCommandResult {
  const lines = rawText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let ok = true;
  let abortReason: string | null = null;
  let windowTitle: string | null = null;
  let windowRect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null = null;
  const uiaElements: UiaElementInfo[] = [];
  let downloadedFileName: string | null = null;

  for (const line of lines) {
    if (line.startsWith('SEQ_ABORT ')) {
      ok = false;
      const reasonMatch = /\breason=(.+?)(?:\s+total_ms=|$)/.exec(line);
      abortReason = reasonMatch?.[1]?.trim() ?? line;
    } else if (line.startsWith('ERROR ') || line.startsWith('BAD_JSON ')) {
      ok = false;
      abortReason = line;
    } else if (line.startsWith('AHK_EXIT ')) {
      const code = Number.parseInt(line.slice('AHK_EXIT '.length).trim(), 10);
      if (Number.isFinite(code) && code !== 0) {
        ok = false;
        abortReason = `ahk_exit_${code}`;
      }
    } else if (line.startsWith('AHK_TIMEOUT ')) {
      ok = false;
      abortReason = line;
    } else if (line.startsWith('UIA_WIN ')) {
      const body = line.slice('UIA_WIN '.length);
      const sepIndex = body.lastIndexOf(' | ');
      if (sepIndex !== -1) {
        windowTitle = body.slice(0, sepIndex).trim();
        windowRect = parseRectTuple(body.slice(sepIndex + 3));
      }
    } else if (line.startsWith('UIA ')) {
      const body = line.slice('UIA '.length);
      const firstSep = body.indexOf(' | ');
      const lastSep = body.lastIndexOf(' | ');
      if (firstSep !== -1 && lastSep > firstSep) {
        const controlType = body.slice(0, firstSep).trim();
        const name = body.slice(firstSep + 3, lastSep).trim();
        const rect = parseRectTuple(body.slice(lastSep + 3));
        if (rect !== null) {
          uiaElements.push({
            controlType,
            name,
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            centerX: rect.x + Math.round(rect.width / 2),
            centerY: rect.y + Math.round(rect.height / 2),
          });
        }
      }
    } else if (line.includes('wait_for_file OK ')) {
      const fileMatch = /\bfile=(\S+)/.exec(line);
      if (fileMatch?.[1] !== undefined) {
        downloadedFileName = fileMatch[1];
      }
    }
  }

  return {
    rawText,
    ok,
    abortReason,
    windowTitle,
    windowRect,
    uiaElements,
    downloadedFileName,
  };
}

/**
 * File-based IPC client communicating with `C:\temp\vnc-control\hands.py` via
 * `inbox\cmd-<id>.json` and `outbox\result-<id>.txt`.
 */
export class HandsDaemonTransport implements HandsTransport {
  private readonly handsDir: string;
  private readonly inboxDir: string;
  private readonly outboxDir: string;
  private readonly aliveFilePath: string;
  private readonly aliveMaxAgeMs: number;
  private readonly pollIntervalMs: number;
  private readonly clock: () => number;

  constructor(options: HandsDaemonTransportOptions) {
    this.handsDir = options.handsDir;
    this.inboxDir = path.join(this.handsDir, 'inbox');
    this.outboxDir = path.join(this.handsDir, 'outbox');
    this.aliveFilePath = path.join(this.handsDir, 'hands.alive');
    this.aliveMaxAgeMs = options.aliveMaxAgeMs ?? DEFAULT_HANDS_ALIVE_MAX_AGE_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.clock = options.clock ?? (() => Date.now());
  }

  /** Checks that `hands.alive` exists and was updated recently by the Session-2 daemon. */
  async checkAlive(): Promise<{ readonly alive: boolean; readonly reason?: string }> {
    try {
      const stat = await fs.stat(this.aliveFilePath);
      const ageMs = Math.max(0, this.clock() - stat.mtimeMs);
      if (ageMs > this.aliveMaxAgeMs) {
        return {
          alive: false,
          reason: `HandsDaemon heartbeat is stale (${Math.round(ageMs / 1000)}s old)`,
        };
      }
      return { alive: true };
    } catch {
      return {
        alive: false,
        reason: `HandsDaemon heartbeat file not found at ${this.aliveFilePath}`,
      };
    }
  }

  /** Dispatches one atomic command file to HandsDaemon and awaits its outbox result file. */
  async runCommand(
    commandId: string,
    payload: HandsCommandPayload,
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<HandsCommandResult> {
    const safeId = commandId.replace(/[^A-Za-z0-9._-]+/g, '_');
    const tmpPath = path.join(this.inboxDir, `cmd-${safeId}.tmp`);
    const cmdPath = path.join(this.inboxDir, `cmd-${safeId}.json`);
    const resultPath = path.join(this.outboxDir, `result-${safeId}.txt`);

    await fs.mkdir(this.inboxDir, { recursive: true });
    await fs.mkdir(this.outboxDir, { recursive: true });
    await fs.rm(resultPath, { force: true });

    const serialized = JSON.stringify(payload);
    await fs.writeFile(tmpPath, serialized, 'utf8');
    try {
      await fs.rename(tmpPath, cmdPath);
    } catch (error: unknown) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }

    const deadline = this.clock() + timeoutMs;
    while (this.clock() < deadline) {
      try {
        const rawText = await fs.readFile(resultPath, 'utf8');
        if (rawText.length > 0 || (await this.isCommandClaimedGone(cmdPath, resultPath))) {
          return parseHandsResultText(rawText);
        }
      } catch {
        // Result not written yet; keep polling.
      }
      await defaultSleep(this.pollIntervalMs);
    }

    throw new Error(`HandsDaemon command "${safeId}" timed out after ${timeoutMs}ms`);
  }

  private async isCommandClaimedGone(cmdPath: string, resultPath: string): Promise<boolean> {
    try {
      await fs.access(resultPath);
      await fs.access(cmdPath);
      return false;
    } catch {
      return true;
    }
  }
}

/**
 * Exposes a single-use, in-memory loopback HTTP endpoint serving `secretValue` to `hands.py`
 * `type_secret` without ever persisting the secret to disk, env, or logs.
 */
export async function withOneTimeSecretServer<T>(
  secretValue: string,
  fn: (endpoint: { readonly url: string; readonly token: string }) => Promise<T>,
): Promise<T> {
  const token = crypto.randomBytes(32).toString('hex');
  const expectedHeader = `Bearer ${token}`;
  let consumed = false;

  const server = http.createServer((req, res) => {
    const authHeader = req.headers.authorization ?? '';
    const authBuf = Buffer.from(authHeader, 'utf8');
    const expBuf = Buffer.from(expectedHeader, 'utf8');
    const authorized =
      authBuf.length === expBuf.length && crypto.timingSafeEqual(authBuf, expBuf);

    if (req.method !== 'GET' || !authorized) {
      res.statusCode = 403;
      res.end('Forbidden');
      return;
    }
    if (consumed) {
      res.statusCode = 410;
      res.end('Gone');
      return;
    }
    consumed = true;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(secretValue);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  if (port <= 0) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('Failed to bind ephemeral loopback secret server');
  }

  try {
    return await fn({
      url: `http://127.0.0.1:${port}/secret`,
      token,
    });
  } finally {
    consumed = true;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
}

/**
 * Derives a short, stable substring for `activate`, `expect_title`, and window matching.
 * Strips the ` - Google Chrome` suffix, avoids long URLs or `&`/`%`/`?`/`=` query tokens
 * (which UIA/AHK may mangle or strip), and falls back to characteristic tokens like
 * `sessionexpired` or `Google Chrome` when appropriate.
 */
export function deriveStableWindowToken(title: string | null | undefined): string {
  const trimmed = (title ?? '').trim();
  if (trimmed.length === 0) {
    return 'Google Chrome';
  }

  const sessionExpiredMatch = /sessionexpired/i.exec(trimmed);
  if (sessionExpiredMatch !== null) {
    return sessionExpiredMatch[0];
  }

  const chromeSuffixMatch = CHROME_WINDOW_TITLE_SUFFIX.exec(trimmed);
  let candidate = chromeSuffixMatch !== null ? trimmed.slice(0, chromeSuffixMatch.index).trim() : trimmed;
  candidate = candidate.replace(/^https?:\/\//i, '').trim();

  // UIA renders an em dash in the real title as " - " (e.g. landing page
  // "Muse \u2014 Your Personal AI Agent..." arrives as "Muse - Your..."),
  // so a token spanning that separator never substring-matches the real
  // window title. Keep only the segment before the first " - ".
  const dashIdx = candidate.indexOf(' - ');
  if (dashIdx >= 3) {
    candidate = candidate.slice(0, dashIdx).trim();
  }

  const unsafeIdx = candidate.search(UNSAFE_TITLE_TOKEN_CHAR);
  if (unsafeIdx !== -1) {
    candidate = candidate.slice(0, unsafeIdx).trim();
  }

  // UIA result text mangles non-ASCII (Vietnamese names, em dash) into replacement
  // chars, so a token containing them never substring-matches the real window title.
  // Keep only the ASCII-safe prefix (e.g. "Chat" from the logged-in Muse title).
  const nonAsciiIdx = candidate.search(/[^\x20-\x7E]/);
  if (nonAsciiIdx !== -1) {
    let prefix = candidate.slice(0, nonAsciiIdx);
    // The ASCII prefix may end mid-word (UIA renders the em dash as " - " and mangles
    // the next word, e.g. "Chat - G<bad>..."); drop that partial trailing word so the
    // token still substring-matches the real title ("Chat").
    if (/[A-Za-z0-9]$/.test(prefix)) {
      prefix = prefix.replace(/[A-Za-z0-9]+$/, '');
    }
    candidate = prefix.replace(/[\s\-_/.:,]+$/, '').trim();
  }

  candidate = truncateAtSafeBoundary(candidate, MAX_WINDOW_TOKEN_LENGTH);
  if (candidate.length < 3) {
    return 'Google Chrome';
  }
  return candidate;
}

function truncateAtSafeBoundary(text: string, maxLen: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) {
    return trimmed.replace(/[\s\-—_/.:,]+$/u, '').trim();
  }

  let slice = trimmed.slice(0, maxLen);
  const lastCode = slice.charCodeAt(slice.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    slice = slice.slice(0, -1);
  }

  let boundary = -1;
  for (let i = slice.length - 1; i >= 12; i -= 1) {
    const ch = slice[i] ?? '';
    if (/[\s\-—_/.:,]/.test(ch)) {
      boundary = i;
      break;
    }
  }

  const cut = (boundary >= 12 ? slice.slice(0, boundary) : slice).replace(/[\s\-—_/.:,]+$/u, '').trim();
  return cut.length >= 3 ? cut : slice.trim();
}

function extractHostname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isLikelyMusePage(
  windowTitle: string | null,
  elements: readonly UiaElementInfo[],
  museBaseUrl: string,
): boolean {
  if (windowTitle === null) {
    return false;
  }
  const trimmed = windowTitle.trim();
  if (trimmed.length === 0 || /muse\s+station/i.test(trimmed)) {
    return false;
  }
  if (
    /sessionexpired|accounts\.google\.com|google\s+accounts|new\s+tab|chrome:\/\/|about:blank/i.test(
      trimmed,
    )
  ) {
    return false;
  }

  const museHost = extractHostname(museBaseUrl);
  const urlHostMatch = /^(?:https?:\/\/)?([a-z0-9.-]+\.[a-z]{2,})(?:[/:?#]|$)/i.exec(trimmed);
  if (urlHostMatch?.[1] !== undefined) {
    const titleHost = urlHostMatch[1].toLowerCase();
    if (titleHost === 'muse.ai' || titleHost.endsWith('.muse.ai')) {
      return true;
    }
    return museHost !== null && (titleHost === museHost || titleHost.endsWith(`.${museHost}`));
  }

  if (/\bmuse\b/i.test(trimmed)) {
    return true;
  }
  if (museHost !== null && trimmed.toLowerCase().includes(museHost)) {
    return true;
  }
  return elements.some((el) => el.controlType === 'Document' && /\bmuse\b/i.test(el.name));
}

function shouldNavigateToMuse(windowTitle: string | null, navProbeOk: boolean): boolean {
  if (!navProbeOk || windowTitle === null || windowTitle.trim().length === 0) {
    return true;
  }
  if (/new\s+tab|sessionexpired|accounts\.google\.com|google\s+accounts/i.test(windowTitle)) {
    return true;
  }
  return !/\bmuse\b/i.test(windowTitle);
}

/** Classifies the current Muse Chrome UI state from UI Automation elements. */
export type DetectedMuseUiState =
  | 'logged_in'
  | 'waiting_code'
  | 'captcha'
  | 'invalid_credentials'
  | 'login_form'
  | 'landing_login_button'
  | 'unknown';

const CODE_PROMPT_PATTERN =
  /verification\s*code|verify\s+your\s+email|enter\s+(?:the\s+)?code|check\s+your\s+email|we\s+sent\s+(?:you\s+)?a\s+code|6-digit|one-time\s*code|mã\s*xác\s*minh|nhập\s*mã/i;
const CAPTCHA_PATTERN = /captcha|verify\s+(?:that\s+)?you\s+are\s+human|checkpoint/i;
const INVALID_CRED_PATTERN =
  /incorrect\s+(?:email|password)|wrong\s+password|invalid\s+(?:email|password|code)|mật\s*khẩu\s*không\s*đúng|too\s+many\s+attempts|try\s+again\s+later/i;
const WORKSPACE_ELEMENT_PATTERN =
  /^(?:New side chat|Side chats|Chat messages|Create a space|Settings|Library|Thư viện|Cài đặt|Bảng feed|Nhắn tin|Đoạn chat phụ|Đoạn chat chính|Ý tưởng|Mục tiêu)$/i;
const LOGIN_ENTRY_BUTTON_PATTERN = /^(?:Log\s*in(?:\s+as\s+.+)?|Sign\s*in|Continue\s+with\s+email|Use\s+another\s+account|Đăng\s*nhập)$/i;

/**
 * Cookie Editor export controls as exposed by UIA. The side-panel/modal button is
 * plain "Export", but the popup variant (verified live 2026-12-16 on MUSE04)
 * names its button "File Export Export", and the format menu item reads
 * "Export Header String". A bare /^export$/i missed the popup button entirely.
 */
export const COOKIE_EDITOR_EXPORT_PATTERN =
  /^(?:export|file\s+export\s+export|export\s+header\s+string|header\s+string)$/i;

/**
 * Second-step format menu ("Export As: JSON / Header String / Netscape",
 * verified live 2026-12-16). Must NOT match the bottom-bar
 * "File Export Export" button again, or the menu just toggles closed.
 */
export const COOKIE_EDITOR_FORMAT_PATTERN =
  /^(?:header\s+string|export\s+header\s+string|export)$/i;

/** Classifies the active Muse tab's UI state purely from UIA elements (zero CDP cookie reads). */
export function classifyMuseUiState(
  windowTitle: string | null,
  elements: readonly UiaElementInfo[],
): DetectedMuseUiState {
  const joinedNames = elements.map((el) => el.name).join('\n');

  if (CAPTCHA_PATTERN.test(joinedNames)) {
    return 'captcha';
  }
  if (INVALID_CRED_PATTERN.test(joinedNames)) {
    return 'invalid_credentials';
  }
  if (CODE_PROMPT_PATTERN.test(joinedNames)) {
    return 'waiting_code';
  }

  const hasOtpInput = elements.some(
    (el) =>
      el.controlType === 'Edit' &&
      /code|otp|verification|mã/i.test(el.name) &&
      !/address and search/i.test(el.name),
  );
  if (hasOtpInput) {
    return 'waiting_code';
  }

  const hasLoginInput = elements.some(
    (el) =>
      el.controlType === 'Edit' &&
      !/address and search/i.test(el.name) &&
      /email|password|username|mật khẩu/i.test(el.name),
  );
  if (hasLoginInput) {
    return 'login_form';
  }

  const hasWorkspace = elements.some((el) => WORKSPACE_ELEMENT_PATTERN.test(el.name));
  const hasMuseDocAndChat =
    elements.some((el) => el.controlType === 'Document' && /^Muse$/i.test(el.name)) &&
    elements.some((el) => el.controlType === 'Hyperlink' && /^Chat$/i.test(el.name));
  if (
    hasWorkspace ||
    hasMuseDocAndChat ||
    (windowTitle !== null && /^Chat\s+[—-]\s+Muse/i.test(windowTitle))
  ) {
    return 'logged_in';
  }

  const hasLoginButton = elements.some(
    (el) =>
      (el.controlType === 'Button' || el.controlType === 'Hyperlink') &&
      LOGIN_ENTRY_BUTTON_PATTERN.test(el.name),
  );
  if (hasLoginButton) {
    return 'landing_login_button';
  }

  return 'unknown';
}

function findElementByPattern(
  elements: readonly UiaElementInfo[],
  controlTypes: ReadonlySet<string>,
  pattern: RegExp,
): UiaElementInfo | null {
  for (const el of elements) {
    if (controlTypes.has(el.controlType) && pattern.test(el.name)) {
      return el;
    }
  }
  return null;
}

/**
 * Picks the clickable landing login button: on-screen candidates only
 * (the landing footer "Log in" sits thousands of px below the fold),
 * preferring the one-tap "Log in as <email>" card when present.
 */
export function findLoginEntryButton(
  elements: readonly UiaElementInfo[],
): UiaElementInfo | null {
  const candidates = elements.filter(
    (el) =>
      (el.controlType === 'Button' || el.controlType === 'Hyperlink') &&
      LOGIN_ENTRY_BUTTON_PATTERN.test(el.name) &&
      el.centerY >= 0 &&
      el.centerY <= 1_000 &&
      el.centerX >= 0,
  );
  return (
    candidates.find((el) => /^log\s*in\s+as\s+/i.test(el.name)) ?? candidates[0] ?? null
  );
}

function escapeAhkLiteral(value: string): string {
  return value.replace(/"/g, '""');
}

function buildLaunchAhkScript(input: {
  readonly mode: 'chrome_profile' | 'launcher';
  readonly chromeExecutable: string;
  readonly profileDirectory: string;
  readonly launcherPath: string | null;
  readonly museBaseUrl: string;
}): string {
  if (input.mode === 'launcher' && input.launcherPath !== null) {
    const workingDir = path.dirname(input.launcherPath);
    return `Run('"${escapeAhkLiteral(input.launcherPath)}"', "${escapeAhkLiteral(workingDir)}")\nSleep(1000)\n`;
  }
  const cmd = `"${escapeAhkLiteral(input.chromeExecutable)}" --profile-directory="${escapeAhkLiteral(input.profileDirectory)}" "${escapeAhkLiteral(input.museBaseUrl)}"`;
  return `Run('${cmd}')\nSleep(1000)\n`;
}

function findDownloadsCookieExportCandidates(
  beforeFiles: ReadonlySet<string>,
  afterFiles: readonly string[],
  preferredName: string | null,
): string | null {
  if (preferredName !== null && afterFiles.includes(preferredName)) {
    return preferredName;
  }
  const ignoredExt = ['.crdownload', '.tmp', '.part', '.opdownload'];
  const candidates = afterFiles.filter((name) => {
    const lower = name.toLowerCase();
    if (beforeFiles.has(name)) {
      return false;
    }
    if (ignoredExt.some((ext) => lower.endsWith(ext))) {
      return false;
    }
    return lower.includes('muse.ai') && (lower.endsWith('.txt') || lower.endsWith('.json'));
  });
  return candidates[0] ?? null;
}

/**
 * Executes GUI-based account relogin via Windows Session-2 HandsDaemon (`hands.py` + AHK v2):
 * launches the mapped Chrome profile or route launcher, checks proxy health fail-closed,
 * enters vault email & password (password transferred via one-time loopback endpoint + AHK stdin,
 * never written to temp files), stops cleanly with `waiting_code` for email-code accounts,
 * exports cookies via Cookie Editor `Ctrl+Shift+K`, and deletes the exported file immediately.
 */
export class HandsGuiReloginExecutor implements ReloginExecutor {
  private readonly museBaseUrl: string;
  private readonly handsTransport: HandsTransport;
  private readonly defaultDownloadsDir: string;
  private readonly checkProxyHealth: ProxyHealthCheckFn;
  private readonly fileOps: ReloginFileOps;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: StationLogger | undefined;
  private cmdSeq = 0;

  constructor(options: HandsGuiReloginExecutorOptions) {
    this.museBaseUrl = options.museBaseUrl;
    this.handsTransport = options.handsTransport;
    this.defaultDownloadsDir = options.defaultDownloadsDir;
    this.checkProxyHealth =
      options.checkProxyHealth ??
      (async (proxyUrl, timeoutMs) => {
        const res = await checkSocks5Health(proxyUrl, timeoutMs);
        return res.healthy;
      });
    this.fileOps = options.fileOps ?? defaultFileOps();
    this.sleep = options.sleep ?? defaultSleep;
    this.logger = options.logger;
  }

  /** Runs one relogin attempt for the given mapped account and vault record. */
  async execute(context: ReloginExecutionContext): Promise<ReloginExecutionOutcome> {
    const { jobId, mapping, mapDefaults, vaultEntry, onPhaseChange } = context;
    if (mapping === null || mapping.mode === 'manual' || mapping.profileDirectory === null) {
      return {
        status: 'manual',
        errorCode: 'manual_profile_unknown',
        reason:
          mapping?.manualReason ??
          'Chưa xác định Chrome profile cho tài khoản này; vui lòng đăng nhập thủ công.',
      };
    }

    if (mapping.proxyUrl !== null) {
      const proxyHealthy = await this.checkProxyHealth(mapping.proxyUrl, 3_000);
      if (!proxyHealthy) {
        return {
          status: 'failed',
          errorCode: 'proxy_unhealthy',
          reason: `Proxy route ${mapping.route} (${mapping.proxyUrl}) không phản hồi; từ chối mở trình duyệt để bảo vệ IP.`,
        };
      }
    }

    const alive = await this.handsTransport.checkAlive();
    if (!alive.alive) {
      return {
        status: 'failed',
        errorCode: 'hands_unavailable',
        reason: alive.reason ?? 'HandsDaemon không khả dụng trong phiên GUI.',
      };
    }

    if (mapping.mode === 'launcher') {
      if (mapping.launcherPath === null || !(await this.fileOps.exists(mapping.launcherPath))) {
        return {
          status: 'failed',
          errorCode: 'launcher_not_found',
          reason: `Không tìm thấy file launcher cho route ${mapping.route}: ${mapping.launcherPath ?? '(trống)'}`,
        };
      }
    }

    onPhaseChange('launching_browser');
    const chromeExecutable =
      mapDefaults?.chromeExecutable ??
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const downloadsDir = mapDefaults?.downloadsDir ?? this.defaultDownloadsDir;
    const cookieShortcut = mapDefaults?.cookieEditorShortcut ?? '^+k';

    await this.handsTransport.runCommand(this.nextCmdId(jobId, 'launch'), {
      ahk: buildLaunchAhkScript({
        mode: mapping.mode,
        chromeExecutable,
        profileDirectory: mapping.profileDirectory,
        launcherPath: mapping.launcherPath,
        museBaseUrl: this.museBaseUrl,
      }),
      timeout_s: 20,
    });

    await this.sleep(4_000);

    // Ensure target Chrome window is focused, maximized, and navigated to museBaseUrl.
    const navProbe = await this.handsTransport.runCommand(this.nextCmdId(jobId, 'nav'), {
      seq: [
        { uia_query: { title_match: 'Muse', exclude_title: 'Muse Station', max_items: 300 } },
      ],
      timeout_s: 30,
    });

    let activeTitle = navProbe.windowTitle ?? 'Google Chrome';
    let navigatedToMuse = false;
    if (shouldNavigateToMuse(navProbe.windowTitle, navProbe.ok)) {
      const navToken = deriveStableWindowToken(activeTitle);
      const gotoRes = await this.handsTransport.runCommand(this.nextCmdId(jobId, 'goto'), {
        seq: [
          { activate: navToken, optional: true },
          // No expect_title in goto: the foreground title flips while the
          // restored tab loads (Untitled -> Muse landing), which made the
          // guard abort navigation with foreground_mismatch (2026-12-16).
          { key: '^l' },
          { type: this.museBaseUrl, key_delay_ms: 15 },
          { key: '{Enter}' },
          { wait_ms: 4_500 },
        ],
        timeout_s: 45,
      });
      if (!gotoRes.ok) {
        const reasonText = gotoRes.abortReason ?? 'unknown';
        return {
          status: 'failed',
          errorCode: 'navigation_failed',
          reason: `Không thể điều hướng trình duyệt tới ${this.museBaseUrl} (${reasonText}).`,
        };
      }
      navigatedToMuse = true;
    }

    onPhaseChange('logging_in');
    // Pin the window inside the visible 600x768 frame before probing login
    // buttons; a previous export-stage position can leave them off-screen.
    await this.fitWindowToScreen(jobId, 'Google Chrome');
    const initialUia = await this.probeMuseUi(jobId, 'state0');
    activeTitle = initialUia.windowTitle ?? activeTitle;
    let latestProbe = initialUia;
    let state = classifyMuseUiState(initialUia.windowTitle, initialUia.uiaElements);
    let currentElements = initialUia.uiaElements;

    // Landing flow can take two clicks: "Log in" opens the one-tap card
    // ("Log in as <email>"), which must be clicked again to enter the
    // workspace (verified live 2026-12-16 on MUSE05). Loop a few times,
    // preferring the one-tap button and ignoring off-screen footer buttons.
    for (let landingAttempt = 0; landingAttempt < 6; landingAttempt += 1) {
      if (!isLikelyMusePage(latestProbe.windowTitle, currentElements, this.museBaseUrl)) {
        break;
      }
      if (state !== 'landing_login_button' && state !== 'unknown') {
        break;
      }
      const loginBtn =
        state === 'landing_login_button' ? findLoginEntryButton(currentElements) : null;
      if (loginBtn === null) {
        // Landing one-tap card still loading (skeleton): only the off-screen
        // footer "Log in" exists yet. Wait and re-probe instead of falling
        // through to a blind cookie export (verified live 2026-12-16).
        if (landingAttempt >= 5) {
          break;
        }
        await this.sleep(3_000);
        const reprobe = await this.probeMuseUi(jobId, `state${landingAttempt + 1}`);
        latestProbe = reprobe;
        activeTitle = reprobe.windowTitle ?? activeTitle;
        currentElements = reprobe.uiaElements;
        state = classifyMuseUiState(reprobe.windowTitle, currentElements);
        continue;
      }
      const openLoginToken = deriveStableWindowToken(activeTitle);
      await this.handsTransport.runCommand(this.nextCmdId(jobId, 'openlogin'), {
        seq: [
          { activate: openLoginToken, optional: true },
          { click: [loginBtn.centerX, loginBtn.centerY], hold_ms: 250 },
          { wait_for_change: { timeout_ms: 10_000, poll_ms: 400, threshold: 3, optional: true } },
          { wait_ms: 1_500 },
        ],
        timeout_s: 30,
      });
      const afterLanding = await this.probeMuseUi(jobId, `state${landingAttempt + 1}`);
      latestProbe = afterLanding;
      activeTitle = afterLanding.windowTitle ?? activeTitle;
      currentElements = afterLanding.uiaElements;
      state = classifyMuseUiState(afterLanding.windowTitle, currentElements);
    }

    if (state === 'captcha') {
      return {
        status: 'manual',
        errorCode: 'captcha_or_challenge',
        reason: 'Upstream yêu cầu xác minh bảo mật/captcha; cần xử lý thủ công.',
      };
    }

    if (state === 'waiting_code') {
      return this.buildWaitingCodeOutcome(mapping.slot, mapping.requiresEmailCode);
    }

    if (state === 'invalid_credentials') {
      return {
        status: 'failed',
        errorCode: 'invalid_credentials',
        reason: 'Đăng nhập bị từ chối bởi upstream (sai thông tin hoặc giới hạn thử lại).',
      };
    }

    if (state === 'login_form') {
      const email = vaultEntry?.email.trim() ?? '';
      const password = vaultEntry?.password ?? null;
      if (email.length === 0 || password === null || password.length === 0) {
        return {
          status: 'failed',
          errorCode: 'missing_vault_credentials',
          reason:
            'Phiên trình duyệt đã đăng xuất nhưng Kho tài khoản chưa có đủ email/mật khẩu để đăng nhập tự động.',
        };
      }

      const loginResult = await this.performUiLogin({
        jobId,
        activeTitle,
        elements: currentElements,
        email,
        password,
        requiresEmailCode: mapping.requiresEmailCode,
        slot: mapping.slot,
      });
      activeTitle = loginResult.activeTitle;
      if (loginResult.outcome !== null) {
        return loginResult.outcome;
      }
    } else if (state !== 'logged_in') {
      const confirmedMusePage =
        isLikelyMusePage(latestProbe.windowTitle, currentElements, this.museBaseUrl) ||
        (navigatedToMuse &&
          latestProbe.windowTitle !== null &&
          !/sessionexpired|accounts\.google\.com|google\s+accounts|new\s+tab|muse\s+station/i.test(
            latestProbe.windowTitle,
          ));
      if (!latestProbe.ok || !confirmedMusePage) {
        return {
          status: 'failed',
          errorCode: 'navigation_failed',
          reason:
            `Không xác định được trang Muse sau điều hướng (title: ${activeTitle || 'trống'}, state: ${state}); ` +
            'từ chối export cookie mù.',
        };
      }
      // Unknown screen on confirmed Muse page: probe Cookie Editor export in case workspace loaded with minimal UIA labels.
      this.logger?.debug('Muse UIA state unclear; attempting Cookie Editor export verification', {
        jobId,
        state,
      });
    }

    const windowToken = deriveStableWindowToken(activeTitle);
    onPhaseChange('exporting_cookies');
    const exportOutcome = await this.exportCookiesViaCookieEditor({
      jobId,
      activeTitle: windowToken,
      downloadsDir,
      cookieShortcut,
    });
    if (
      exportOutcome.status !== 'waiting_code' &&
      activeTitle.trim().length > 0 &&
      !/muse\s+station/i.test(activeTitle) &&
      !/muse\s+station/i.test(windowToken)
    ) {
      await this.closeReloginWindow(jobId, windowToken);
    }
    return exportOutcome;
  }

  private async closeReloginWindow(jobId: string, windowTitle: string): Promise<void> {
    const windowToken = deriveStableWindowToken(windowTitle);
    if (windowToken.length === 0 || /muse\s+station/i.test(windowToken)) {
      return;
    }
    try {
      await this.handsTransport.runCommand(this.nextCmdId(jobId, 'close'), {
        ahk:
          `SetTitleMatchMode(2)\n` +
          `for hwnd in WinGetList("${escapeAhkLiteral(windowToken)}", , "Muse Station") {\n` +
          `  if (!InStr(WinGetTitle("ahk_id " hwnd), "Muse Station", false)) {\n` +
          `    WinClose("ahk_id " hwnd)\n` +
          `    break\n` +
          `  }\n` +
          `}\n`,
        timeout_s: 15,
      });
    } catch {
      // Best-effort cleanup of relogin browser window.
    }
  }

  private async performUiLogin(input: {
    readonly jobId: string;
    readonly activeTitle: string;
    readonly elements: readonly UiaElementInfo[];
    readonly email: string;
    readonly password: string;
    readonly requiresEmailCode: boolean;
    readonly slot: string;
  }): Promise<{ readonly outcome: ReloginExecutionOutcome | null; readonly activeTitle: string }> {
    let elements = input.elements;
    let activeTitle = input.activeTitle;

    const emailField = findElementByPattern(
      elements,
      new Set(['Edit']),
      /email|username/i,
    );
    let passwordField = findElementByPattern(
      elements,
      new Set(['Edit']),
      /password|mật khẩu/i,
    );

    if (emailField !== null) {
      const emailWindowToken = deriveStableWindowToken(activeTitle);
      const emailSteps: Array<Record<string, unknown>> = [
        { activate: emailWindowToken },
        { click: [emailField.centerX, emailField.centerY], hold_ms: 250 },
        { key: '^a', expect_title: emailWindowToken },
        { type: input.email, key_delay_ms: 25, expect_title: emailWindowToken },
      ];
      if (passwordField === null) {
        const nextBtn = findElementByPattern(
          elements,
          new Set(['Button']),
          /^(?:Continue|Next|Submit|Tiếp tục)$/i,
        );
        if (nextBtn !== null) {
          emailSteps.push({ click: [nextBtn.centerX, nextBtn.centerY], hold_ms: 250 });
        } else {
          emailSteps.push({ key: '{Enter}', expect_title: emailWindowToken });
        }
        emailSteps.push({
          wait_for_change: { timeout_ms: 12_000, poll_ms: 400, threshold: 3, optional: true },
        });
      }

      await this.handsTransport.runCommand(this.nextCmdId(input.jobId, 'email'), {
        seq: emailSteps,
        timeout_s: 45,
      });

      if (passwordField === null) {
        const afterEmail = await this.probeMuseUi(input.jobId, 'after_email');
        activeTitle = afterEmail.windowTitle ?? activeTitle;
        elements = afterEmail.uiaElements;
        const postEmailState = classifyMuseUiState(afterEmail.windowTitle, elements);
        if (postEmailState === 'waiting_code') {
          return {
            outcome: this.buildWaitingCodeOutcome(input.slot, input.requiresEmailCode),
            activeTitle,
          };
        }
        if (postEmailState === 'captcha') {
          return {
            outcome: {
              status: 'manual',
              errorCode: 'captcha_or_challenge',
              reason: 'Upstream yêu cầu xác minh bảo mật/captcha; cần xử lý thủ công.',
            },
            activeTitle,
          };
        }
        passwordField = findElementByPattern(elements, new Set(['Edit']), /password|mật khẩu/i);
      }
    }

    if (passwordField === null) {
      if (input.requiresEmailCode) {
        return {
          outcome: this.buildWaitingCodeOutcome(input.slot, true),
          activeTitle,
        };
      }
      return {
        outcome: {
          status: 'failed',
          errorCode: 'password_field_not_found',
          reason: 'Không tìm thấy ô nhập mật khẩu trên trang đăng nhập.',
        },
        activeTitle,
      };
    }

    const submitBtn = findElementByPattern(
      elements,
      new Set(['Button']),
      /^(?:Continue|Log\s*in|Sign\s*in|Submit|Next|Đăng\s*nhập|Tiếp tục)$/i,
    );

    const passWindowToken = deriveStableWindowToken(activeTitle);
    await withOneTimeSecretServer(input.password, async ({ url, token }) => {
      const steps: Array<Record<string, unknown>> = [
        { activate: passWindowToken },
        { click: [passwordField.centerX, passwordField.centerY], hold_ms: 250 },
        { key: '^a', expect_title: passWindowToken },
        { type_secret: { url, token, key_delay_ms: 25, expect_title: passWindowToken } },
      ];
      if (submitBtn !== null) {
        steps.push({ click: [submitBtn.centerX, submitBtn.centerY], hold_ms: 250 });
      } else {
        steps.push({ key: '{Enter}', expect_title: passWindowToken });
      }
      steps.push({
        wait_for_change: { timeout_ms: 15_000, poll_ms: 500, threshold: 3, optional: true },
      });

      await this.handsTransport.runCommand(this.nextCmdId(input.jobId, 'pass'), {
        seq: steps,
        timeout_s: 60,
      });
    });

    await this.sleep(2_500);
    const afterPass = await this.probeMuseUi(input.jobId, 'after_pass');
    activeTitle = afterPass.windowTitle ?? activeTitle;
    const finalState = classifyMuseUiState(afterPass.windowTitle, afterPass.uiaElements);

    if (finalState === 'waiting_code') {
      return {
        outcome: this.buildWaitingCodeOutcome(input.slot, input.requiresEmailCode),
        activeTitle,
      };
    }
    if (finalState === 'invalid_credentials') {
      return {
        outcome: {
          status: 'failed',
          errorCode: 'invalid_credentials',
          reason: 'Đăng nhập thất bại: email hoặc mật khẩu không đúng hoặc bị giới hạn.',
        },
        activeTitle,
      };
    }
    if (finalState === 'captcha') {
      return {
        outcome: {
          status: 'manual',
          errorCode: 'captcha_or_challenge',
          reason: 'Upstream yêu cầu xác minh bảo mật/captcha; cần xử lý thủ công.',
        },
        activeTitle,
      };
    }
    if (finalState !== 'logged_in' && input.requiresEmailCode) {
      return {
        outcome: this.buildWaitingCodeOutcome(input.slot, true),
        activeTitle,
      };
    }
    if (
      finalState !== 'logged_in' &&
      (!afterPass.ok ||
        (afterPass.windowTitle !== null &&
          !isLikelyMusePage(afterPass.windowTitle, afterPass.uiaElements, this.museBaseUrl) &&
          !/^chat\s*[\u2014-]\s+/i.test(afterPass.windowTitle)))
    ) {
      return {
        outcome: {
          status: 'failed',
          errorCode: 'navigation_failed',
          reason:
            `Không xác nhận được giao diện Muse sau khi đăng nhập (title: ${activeTitle || 'trống'}, state: ${finalState}); ` +
            'từ chối export cookie mù.',
        },
        activeTitle,
      };
    }
    return { outcome: null, activeTitle };
  }

  /**
   * Moves/resizes the Chrome window fully inside the visible screen.
   * The VPS session can be a narrow 600px-wide RDP surface while Chrome restores
   * a wider window whose right edge (toolbar + Cookie Editor popup anchored to
   * it) sits off-screen; UIA then reports the Export button at x beyond the
   * screen and clicks land nowhere (verified live 2026-12-16 on MUSE04).
   * Best-effort: failure here must not abort the export attempt.
   */
  private async fitWindowToScreen(jobId: string, windowToken: string): Promise<void> {
    const token = escapeAhkLiteral(windowToken);
    try {
      await this.handsTransport.runCommand(this.nextCmdId(jobId, 'ce_fit'), {
        ahk:
          `SetTitleMatchMode(2)\n` +
          `for hwnd in WinGetList("${token}", , "Muse Station") {\n` +
          `  if (InStr(WinGetTitle("ahk_id " hwnd), "Muse Station", false))\n` +
          `    continue\n` +
          `  WinRestore("ahk_id " hwnd)\n` +
          `  WinGetPos(&wx, &wy, &ww, &wh, "ahk_id " hwnd)\n` +
          // Visible RDP frame is 600x768 even though A_ScreenWidth reports
          // the 1024px virtual desktop. Pin the window to 0,0,600,768 so the
          // Cookie Editor side panel (right side of the window) and its
          // Export icon stay visible/clickable, and a previous export-stage
          // shift does not leave login buttons off-screen (2026-12-16).
          `  nw := Min(ww, 600)\n` +
          `  nh := Min(wh, 768)\n` +
          `  nx := 0\n` +
          `  ny := 0\n` +
          `  if (nx != wx || ny != wy || nw != ww || nh != wh)\n` +
          `    WinMove(nx, ny, nw, nh, "ahk_id " hwnd)\n` +
          `  WinActivate("ahk_id " hwnd)\n` +
          `  break\n` +
          `}\n` +
          `Sleep(400)\n`,
        timeout_s: 15,
      });
    } catch {
      // Best-effort window fitting before opening Cookie Editor.
    }
  }

  private async exportCookiesViaCookieEditor(input: {
    readonly jobId: string;
    readonly activeTitle: string;
    readonly downloadsDir: string;
    readonly cookieShortcut: string;
  }): Promise<ReloginExecutionOutcome> {
    const windowToken = deriveStableWindowToken(input.activeTitle);
    const beforeFiles = new Set(await this.fileOps.listDir(input.downloadsDir));

    // Step 0: Keep the whole Chrome window on-screen so the Cookie Editor
    // popup (anchored to the toolbar's right edge) and its Export button
    // are clickable on narrow RDP surfaces.
    await this.fitWindowToScreen(input.jobId, windowToken);

    // Step 1: Open Cookie Editor side panel using Ctrl+Shift+K and wait for UI change.
    const openRes = await this.handsTransport.runCommand(this.nextCmdId(input.jobId, 'ce_open'), {
      seq: [
        { activate: windowToken, optional: true },
        { key: input.cookieShortcut, expect_title: windowToken },
        { wait_for_change: { timeout_ms: 5_000, poll_ms: 200, threshold: 2, optional: true } },
        { uia_query: { title_match: windowToken, exclude_title: 'Muse Station', max_items: 450 } },
      ],
      timeout_s: 35,
    });

    if (!openRes.ok) {
      const reasonText = openRes.abortReason ?? 'unknown';
      if (/activate_timeout|foreground_mismatch/i.test(reasonText)) {
        return {
          status: 'failed',
          errorCode: 'gui_session_suspended',
          reason:
            `Không thể kích hoạt cửa sổ Chrome để mở Cookie Editor (${reasonText}); ` +
            'phiên RDP Session 2 đang bị thu nhỏ hoặc ngắt hiển thị.',
        };
      }
      return {
        status: 'failed',
        errorCode: 'cookie_editor_open_failed',
        reason: `Không mở được Cookie Editor (${input.cookieShortcut}): ${reasonText}`,
      };
    }

    // Fresh Cookie Editor installs have no host permission: the popup only
    // shows "You do not have the permission required to read the cookies for
    // this page." with This site / All sites request buttons. Fail with a
    // clear, actionable error instead of a generic export_not_found.
    const permissionMissing = openRes.uiaElements.some((el) =>
      /permission required to read the cookies/i.test(el.name),
    );
    if (permissionMissing) {
      return {
        status: 'failed',
        errorCode: 'cookie_editor_permission_missing',
        reason:
          'Cookie-Editor chưa được cấp quyền đọc cookie cho trang này; ' +
          'cần mở popup một lần và chọn All sites -> Allow trong profile này.',
      };
    }

    // Step 2: Locate Export trigger inside Cookie Editor side panel via UIA (or right-bar fallback) & click Export modal button.
    // Button only: the side panel also exposes a plain Text "Export" label
    // under its toolbar icon; clicking the label does nothing and blocks
    // the icon fallback below (verified live 2026-12-16 on MUSE08).
    let exportTrigger = findElementByPattern(
      openRes.uiaElements,
      new Set(['Button']),
      COOKIE_EDITOR_EXPORT_PATTERN,
    );

    if (exportTrigger === null && openRes.windowRect !== null) {
      // Cookie Editor toolbar icons have no UIA names. Verified live 2026-12-16:
      // sidepanel Document at (245,170); Export (arrow-up) icon centre is +65,+108
      // from the Document origin. The next icon (+93) is Import, not Export.
      const sidePanel = openRes.uiaElements.find(
        (el) => el.controlType === 'Document' && /sidepanel/i.test(el.name),
      );
      const wr = openRes.windowRect;
      const rightBarX = sidePanel !== undefined ? sidePanel.x + 65 : wr.x + wr.width - 32;
      const exportIconY =
        sidePanel !== undefined
          ? sidePanel.y + 108
          : wr.y + Math.min(315, Math.round(wr.height * 0.42));
      const clickIconRes = await this.handsTransport.runCommand(
        this.nextCmdId(input.jobId, 'ce_icon'),
        {
          seq: [
            { click: [rightBarX, exportIconY], hold_ms: 0 },
            { wait_for_change: { timeout_ms: 4_000, poll_ms: 200, threshold: 2, optional: true } },
            { uia_query: { title_match: windowToken, exclude_title: 'Muse Station', max_items: 450 } },
          ],
          timeout_s: 30,
        },
      );
      exportTrigger = findElementByPattern(
        clickIconRes.uiaElements,
        new Set(['Button']),
        COOKIE_EDITOR_EXPORT_PATTERN,
      );
    }

    if (exportTrigger === null) {
      return {
        status: 'failed',
        errorCode: 'cookie_editor_export_not_found',
        reason: 'Không tìm thấy nút Export trong Cookie Editor sau khi nhấn Ctrl+Shift+K.',
      };
    }

    // Click Export, then the Header String format button if a menu opens.
    // NOTE: no `activate` step before these clicks — activating the main
    // Chrome window closes the extension popup, so the click would land on
    // the page and no file is ever downloaded (verified live 2026-12-16).
    const clickExportRes = await this.handsTransport.runCommand(
      this.nextCmdId(input.jobId, 'ce_export'),
      {
        seq: [
          { click: [exportTrigger.centerX, exportTrigger.centerY], hold_ms: 0 },
          {
            wait_for_file: {
              dir: input.downloadsDir,
              glob: DEFAULT_COOKIE_FILE_GLOB,
              min_bytes: 20,
              newer_than_seq: true,
              timeout_ms: 5_000,
              poll_ms: 250,
              optional: true,
            },
          },
        ],
        timeout_s: 25,
      },
    );

    let exportedFileName = clickExportRes.downloadedFileName;
    if (exportedFileName === null) {
      const afterFiles = await this.fileOps.listDir(input.downloadsDir);
      exportedFileName = findDownloadsCookieExportCandidates(beforeFiles, afterFiles, null);
    }

    if (exportedFileName === null) {
      // First click opens the "Export As:" format menu; click Header String.
      const modalProbe = await this.probeMuseUi(input.jobId, 'ce_modal', windowToken);
      const modalExportBtn = findElementByPattern(
        modalProbe.uiaElements,
        new Set(['Button']),
        COOKIE_EDITOR_FORMAT_PATTERN,
      );
      if (modalExportBtn !== null) {
        const secondClickRes = await this.handsTransport.runCommand(
          this.nextCmdId(input.jobId, 'ce_export2'),
          {
            seq: [
              { click: [modalExportBtn.centerX, modalExportBtn.centerY], hold_ms: 0 },
              {
                wait_for_file: {
                  dir: input.downloadsDir,
                  glob: DEFAULT_COOKIE_FILE_GLOB,
                  min_bytes: 20,
                  newer_than_seq: true,
                  timeout_ms: 15_000,
                  poll_ms: 250,
                  optional: false,
                },
              },
            ],
            timeout_s: 30,
          },
        );
        exportedFileName = secondClickRes.downloadedFileName;
      }
    }

    if (exportedFileName === null) {
      const afterFiles = await this.fileOps.listDir(input.downloadsDir);
      exportedFileName = findDownloadsCookieExportCandidates(beforeFiles, afterFiles, null);
    }

    if (exportedFileName === null) {
      return {
        status: 'failed',
        errorCode: 'cookie_export_timeout',
        reason: 'Không nhận được file cookie xuất từ Cookie Editor trong thư mục Downloads.',
      };
    }

    const exportedFilePath = path.join(input.downloadsDir, exportedFileName);
    try {
      const rawContent = await this.fileOps.readText(exportedFilePath);
      const cookies = parseCookieExportContent(rawContent);
      return {
        status: 'cookies_exported',
        cookies,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: 'failed',
        errorCode: 'cookie_export_invalid',
        reason: `File cookie xuất từ Cookie Editor không hợp lệ hoặc thiếu hatch_sess (${message}).`,
      };
    } finally {
      await this.fileOps.removeFile(exportedFilePath).catch(() => undefined);
    }
  }

  private async probeMuseUi(
    jobId: string,
    tag: string,
    titleMatch = 'Muse',
  ): Promise<HandsCommandResult> {
    return this.handsTransport.runCommand(this.nextCmdId(jobId, tag), {
      seq: [
        { uia_query: { title_match: titleMatch, exclude_title: 'Muse Station', max_items: 450 } },
      ],
      timeout_s: 30,
    });
  }

  private buildWaitingCodeOutcome(slot: string, requiresEmailCode: boolean): ReloginExecutionOutcome {
    const slotNote = requiresEmailCode ? `Nick ${slot} dùng mã email` : `Nick ${slot}`;
    return {
      status: 'waiting_code',
      errorCode: 'waiting_code',
      reason:
        `${slotNote}: đã dừng ở bước mã xác minh (waiting_code). ` +
        'Giới hạn: đang chờ chuyển tiếp email / nhập mã xác minh thủ công; hệ thống KHÔNG tự đoán mã.',
    };
  }

  private nextCmdId(jobId: string, tag: string): string {
    this.cmdSeq += 1;
    return `${jobId}_${tag}_${this.cmdSeq}`;
  }
}
