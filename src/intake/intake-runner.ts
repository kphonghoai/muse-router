import { StationError, notFoundError } from '../errors/station-error.ts';
import { REDACTED_VALUE, SecretRedactor, type StationLogger } from '../logger.ts';
import type { AccountPool, Clock } from '../pool/account-pool.ts';
import { extractCookieSecretValues } from '../pool/cookie-parser.ts';
import { type AccountRecord, DEFAULT_PROXY_ID } from '../pool/types.ts';
import {
  type ReloginMapDocument,
  type ReloginSlotMapping,
  loadReloginMap,
  upsertReloginMapSlot,
} from '../relogin/relogin-map.ts';
import type { ReloginExecutor, ReloginService } from '../relogin/relogin-service.ts';
import type { ReloginJobPhase } from '../relogin/types.ts';
import {
  INTAKE_STEP_DEFINITIONS,
  type IntakeCapabilityRecord,
  type IntakeRecord,
  type IntakeStatus,
  type IntakeStepNumber,
  type IntakeStepRecord,
  type IntakeStore,
} from '../storage/intake-store.ts';
import type { VaultEntryRecord, VaultStore } from '../storage/vault-store.ts';
import type { AccountTester } from '../upstream/account-tester.ts';
import {
  type GmailCreateDriver,
  type GmailCreatePlan,
  buildGmailCreatePlan,
} from './gmail-create.ts';
import { type IntakeLauncherPlan, ensureIntakeLauncher } from './launcher-generator.ts';
import {
  COOKIE_EDITOR_EXTENSION_ID,
  allocateChromeProfile,
  checkCookieEditorInstalled,
} from './profile-allocator.ts';
import { getProtonRouteDefinition } from './route-allocator.ts';

const NAMED_HATCH_COOKIE_KEYS = new Set<string>([
  'hatch_sess',
  'hatch_vml',
  'hatch_gw',
  'hatch_native_auth_device',
]);

/** Options accepted by {@link IntakeRunnerService}. */
export interface IntakeRunnerServiceOptions {
  readonly intakeStore: IntakeStore;
  readonly vaultStore: VaultStore;
  readonly accountPool: AccountPool;
  readonly accountTester: AccountTester;
  readonly reloginService: ReloginService;
  readonly executor: ReloginExecutor;
  readonly reloginMapPath: string;
  readonly tzRouteDir: string;
  readonly chromeUserDataDir: string;
  readonly mapLoader?: (filePath: string) => Promise<ReloginMapDocument | null>;
  readonly checkExtensionInstalled?: (
    userDataDir: string,
    profileDirectory: string,
  ) => Promise<boolean>;
  readonly listProfileDir?: (dirPath: string) => Promise<readonly string[]>;
  readonly clock?: Clock;
  readonly logger?: StationLogger;
  readonly redactor?: SecretRedactor;
  /** Driver for the `gmail_create` step; absent = gmail step cannot open Chrome. */
  readonly gmailDriver?: GmailCreateDriver;
  readonly chromeExecutable?: string;
}

/** Result returned by {@link IntakeRunnerService.runGmailCreate}. */
export interface RunGmailCreateResult {
  readonly intake: IntakeRecord;
  readonly dryRun: boolean;
  readonly started: boolean;
  readonly waitingUser: boolean;
  readonly plan: GmailCreatePlan;
}

/** Result returned by {@link IntakeRunnerService.runIntake}. */
export interface RunIntakeResult {
  readonly intake: IntakeRecord;
  readonly dryRun: boolean;
  readonly started: boolean;
  readonly alreadyCompleted: boolean;
  readonly waitingUser: boolean;
  readonly plan: IntakeLauncherPlan | null;
}

function createDriverBusyError(message: string): StationError {
  return new StationError('idempotency_conflict', message, {
    statusCode: 409,
    errorType: 'conflict_error',
  });
}

function scrubSecretText(
  rawText: string,
  redactor: SecretRedactor,
  password: string | null | undefined,
): string {
  let result = redactor.redactString(rawText);
  if (typeof password === 'string' && password.length > 0) {
    result = result.split(password).join(REDACTED_VALUE);
  }
  return result.replace(/\s+/g, ' ').trim().slice(0, 400);
}

function normalizeStepsArray(existingSteps: readonly IntakeStepRecord[]): IntakeStepRecord[] {
  const byStep = new Map(existingSteps.map((step) => [step.step, step]));
  return INTAKE_STEP_DEFINITIONS.map((def) => {
    const existing = byStep.get(def.step);
    if (existing !== undefined) {
      return { ...existing };
    }
    return {
      ...def,
      status: 'pending',
      detail: null,
      updatedAt: null,
    };
  });
}

function patchStepRecord(
  steps: readonly IntakeStepRecord[],
  targetStep: IntakeStepNumber,
  patch: Partial<Pick<IntakeStepRecord, 'status' | 'detail' | 'updatedAt'>>,
): IntakeStepRecord[] {
  const normalized = normalizeStepsArray(steps);
  return normalized.map((step) => {
    if (step.step !== targetStep) {
      return step;
    }
    return {
      ...step,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.detail !== undefined ? { detail: patch.detail } : {}),
      ...(patch.updatedAt !== undefined ? { updatedAt: patch.updatedAt } : {}),
    };
  });
}

function buildSyntheticAccountForExecutor(
  intake: IntakeRecord,
  plan: IntakeLauncherPlan,
): AccountRecord {
  return {
    id: intake.accountId ?? intake.id,
    label: intake.stationLabel,
    cookies: { hatch_sess: 'intake_pending' },
    enabled: false,
    disabledReason: 'intake_pending',
    proxyId: plan.proxyUrl ?? DEFAULT_PROXY_ID,
    videoCapable: true,
    plan: null,
    tokenCredit: null,
    stats: {
      requestCount: 0,
      successCount: 0,
      failureCount: 0,
      lastUsedAt: null,
    },
    keepAlive: {
      lastPingAt: null,
      lastStatus: 'unknown',
    },
    createdAt: intake.createdAt,
    updatedAt: intake.updatedAt,
  };
}

function buildDryRunPlanDetail(plan: IntakeLauncherPlan): string {
  const launcherText =
    plan.launcherPath !== null
      ? `launcher=${plan.launcherPath}`
      : 'mode=chrome_profile (không cần .bat)';
  return (
    `[Dry-run] Kế hoạch: route=${plan.routeLabel}, proxy=${plan.proxyUrl ?? 'direct'}, ` +
    `tz=${plan.timezone}, profile=${plan.profileDirectory} (port ${plan.debugPort}), ${launcherText}`
  );
}

/**
 * Coordinates Intake Wizard Phase 2 execution: profile allocation (>= 18), route launcher
 * generation, Cookie Editor preflight, single-driver GUI login via {@link ReloginExecutor},
 * account pool & `relogin-map.json` onboarding, and {@link AccountTester} capability classification.
 */
export class IntakeRunnerService {
  private readonly intakeStore: IntakeStore;
  private readonly vaultStore: VaultStore;
  private readonly accountPool: AccountPool;
  private readonly accountTester: AccountTester;
  private readonly reloginService: ReloginService;
  private readonly executor: ReloginExecutor;
  private readonly reloginMapPath: string;
  private readonly tzRouteDir: string;
  private readonly chromeUserDataDir: string;
  private readonly mapLoader: (filePath: string) => Promise<ReloginMapDocument | null>;
  private readonly checkExtensionInstalled: (
    userDataDir: string,
    profileDirectory: string,
  ) => Promise<boolean>;
  private readonly listProfileDir: ((dirPath: string) => Promise<readonly string[]>) | undefined;
  private readonly clock: Clock;
  private readonly logger: StationLogger | undefined;
  private readonly redactor: SecretRedactor;
  private readonly gmailDriver: GmailCreateDriver | undefined;
  private readonly chromeExecutable: string | undefined;

  private activeIntakeId: string | null = null;
  private activePromise: Promise<void> | null = null;

  constructor(options: IntakeRunnerServiceOptions) {
    this.intakeStore = options.intakeStore;
    this.vaultStore = options.vaultStore;
    this.accountPool = options.accountPool;
    this.accountTester = options.accountTester;
    this.reloginService = options.reloginService;
    this.executor = options.executor;
    this.reloginMapPath = options.reloginMapPath;
    this.tzRouteDir = options.tzRouteDir;
    this.chromeUserDataDir = options.chromeUserDataDir;
    this.mapLoader = options.mapLoader ?? ((filePath) => loadReloginMap(filePath));
    this.checkExtensionInstalled =
      options.checkExtensionInstalled ??
      (async (userDataDir, profileDirectory) => {
        const res = await checkCookieEditorInstalled({ userDataDir, profileDirectory });
        return res.installed;
      });
    this.listProfileDir = options.listProfileDir;
    this.clock = options.clock ?? (() => new Date());
    this.logger = options.logger;
    this.redactor = options.redactor ?? options.logger?.redactor ?? new SecretRedactor();
    this.gmailDriver = options.gmailDriver;
    this.chromeExecutable = options.chromeExecutable;
  }

  /** Returns `true` if `intakeId` currently owns the background runner. */
  isIntakeActive(intakeId: string): boolean {
    return this.activeIntakeId === intakeId;
  }

  /** Returns the currently executing intake ID, or `null` when idle. */
  getActiveIntakeId(): string | null {
    return this.activeIntakeId;
  }

  /** Waits for any in-flight background intake pipeline run to finish. */
  async waitForIdle(): Promise<void> {
    while (this.activePromise !== null) {
      await this.activePromise;
    }
  }

  /**
   * Executes or resumes an Intake Wizard record:
   * - `dryRun: true`: allocates Chrome profile (`>= 18`), generates launcher (if non-direct),
   *   and returns the plan without launching Chrome, logging in, or creating an account.
   * - `dryRun: false`: enforces single-driver lock (409 if ReloginService or another intake
   *   is active), checks Cookie Editor extension preflight, and runs the async login/import/test flow.
   */
  async runIntake(
    intakeId: string,
    options: { readonly dryRun?: boolean } = {},
  ): Promise<RunIntakeResult> {
    const intake = await this.intakeStore.get(intakeId);
    if (intake === null) {
      throw notFoundError(`Intake "${intakeId}" not found`);
    }

    const dryRun = options.dryRun === true;
    if (
      intake.gmail !== null &&
      intake.gmail !== undefined &&
      intake.gmail.status !== 'confirmed'
    ) {
      throw new StationError(
        'validation_error',
        'Gmail chưa được xác nhận tạo xong (bước gmail_create). Hãy mở trang đăng ký Gmail, ' +
          'tự nhập SĐT/mã/mật khẩu/CAPTCHA trên VPS rồi bấm "Xác nhận Gmail đã tạo" trước khi nạp nick Muse.',
        { statusCode: 400, errorType: 'invalid_request_error' },
      );
    }
    const [mapDoc, allIntakes] = await Promise.all([
      this.safeLoadMap(),
      this.intakeStore.list(),
    ]);

    if (!dryRun) {
      if (
        intake.status === 'completed' &&
        intake.accountId !== null &&
        intake.accountId !== undefined &&
        intake.capability !== null &&
        intake.capability !== undefined
      ) {
        return {
          intake,
          dryRun: false,
          started: false,
          alreadyCompleted: true,
          waitingUser: false,
          plan: null,
        };
      }

      this.assertSingleDriverAvailable(intake.id);
    }

    const allocated = await allocateChromeProfile({
      existingProfileDirectory: intake.profileDirectory,
      reloginMap: mapDoc,
      intakes: allIntakes,
      userDataDir: this.chromeUserDataDir,
      listDir: this.listProfileDir,
    });

    // Persist allocated profile durably BEFORE generating launcher / launching Chrome.
    await this.intakeStore.update(intake.id, (current) => ({
      ...current,
      profileDirectory: allocated.profileDirectory,
    }));

    const plan = await ensureIntakeLauncher({
      slot: intake.slot,
      route: intake.route,
      profileDirectory: allocated.profileDirectory,
      profileNumber: allocated.profileNumber,
      debugPort: allocated.debugPort,
      tzRouteDir: this.tzRouteDir,
      chromeExecutable: mapDoc?.defaults.chromeExecutable,
    });

    if (dryRun) {
      const updatedDryRun = await this.intakeStore.update(intake.id, (current, nowIso) => {
        const nextSteps = patchStepRecord(current.steps, 4, {
          status: 'in_progress',
          detail: buildDryRunPlanDetail(plan),
          updatedAt: nowIso,
        });
        return {
          ...current,
          profileDirectory: plan.profileDirectory,
          launcherPath: plan.launcherPath,
          lastError: null,
          status: current.status === 'completed' ? 'completed' : 'in_progress',
          currentStep: current.currentStep < 4 ? 4 : current.currentStep,
          steps: nextSteps,
        };
      });

      return {
        intake: updatedDryRun ?? intake,
        dryRun: true,
        started: false,
        alreadyCompleted: false,
        waitingUser: false,
        plan,
      };
    }

    const hasExistingAccount = await this.hasLinkedAccountInPool(intake.accountId);

    if (!hasExistingAccount) {
      const extensionInstalled = await this.checkExtensionInstalled(
        this.chromeUserDataDir,
        plan.profileDirectory,
      );
      if (!extensionInstalled) {
        const launchHint =
          plan.launcherPath !== null
            ? `mở launcher ${plan.launcherPath}`
            : `mở Chrome với profile "${plan.profileDirectory}"`;
        const step4Detail =
          `Profile ${plan.profileDirectory} chưa cài extension Cookie Editor (${COOKIE_EDITOR_EXTENSION_ID}). ` +
          `Vui lòng ${launchHint}, cài Cookie Editor từ Chrome Web Store, vào chrome://extensions/shortcuts ` +
          'gán phím tắt Ctrl+Shift+K cho Cookie Editor rồi bấm "Tiếp tục sau xác minh".';
        const step6Detail =
          `Đang chờ cài Cookie Editor (${COOKIE_EDITOR_EXTENSION_ID}) và gán phím tắt Ctrl+Shift+K tại chrome://extensions/shortcuts trước khi xuất cookie.`;

        const waitingIntake = await this.intakeStore.update(intake.id, (current, nowIso) => {
          let nextSteps = patchStepRecord(current.steps, 4, {
            status: 'waiting_user',
            detail: step4Detail,
            updatedAt: nowIso,
          });
          nextSteps = patchStepRecord(nextSteps, 6, {
            status: 'pending',
            detail: step6Detail,
            updatedAt: nowIso,
          });
          return {
            ...current,
            profileDirectory: plan.profileDirectory,
            launcherPath: plan.launcherPath,
            lastError: null,
            status: 'waiting_user',
            currentStep: 4,
            steps: nextSteps,
          };
        });

        this.logger?.info('Intake paused at Cookie Editor preflight', {
          intakeId: intake.id,
          profileDirectory: plan.profileDirectory,
        });

        return {
          intake: waitingIntake ?? intake,
          dryRun: false,
          started: false,
          alreadyCompleted: false,
          waitingUser: true,
          plan,
        };
      }
    }

    const runningIntake = await this.intakeStore.update(intake.id, (current, nowIso) => {
      const startStep: IntakeStepNumber = hasExistingAccount ? 7 : 4;
      const detail = hasExistingAccount
        ? 'Đang chạy lại kiểm tra capability tài khoản (Bước 7)...'
        : `Đang khởi chạy ${plan.profileDirectory} (${plan.routeLabel})...`;
      const nextSteps = patchStepRecord(current.steps, startStep, {
        status: 'in_progress',
        detail,
        updatedAt: nowIso,
      });
      return {
        ...current,
        profileDirectory: plan.profileDirectory,
        launcherPath: plan.launcherPath,
        lastError: null,
        status: 'in_progress',
        currentStep: startStep,
        steps: nextSteps,
      };
    });

    // Re-check single-driver lock right before claiming activeIntakeId after async preflight.
    this.assertSingleDriverAvailable(intake.id);
    this.activeIntakeId = intake.id;
    const runPromise = this.executePipelineAsync(intake.id, plan, mapDoc).finally(() => {
      if (this.activeIntakeId === intake.id) {
        this.activeIntakeId = null;
      }
      if (this.activePromise === runPromise) {
        this.activePromise = null;
      }
    });
    this.activePromise = runPromise;

    return {
      intake: runningIntake ?? intake,
      dryRun: false,
      started: true,
      alreadyCompleted: false,
      waitingUser: false,
      plan,
    };
  }


  /**
   * Runs the `gmail_create` step (step 1) for an intake started before its
   * Gmail exists:
   * - `dryRun: true`: allocates profile (>= 18) + launcher and returns the
   *   plan (URL/profile/route/timezone) WITHOUT opening Chrome.
   * - `dryRun: false`: single-driver lock, opens accounts.google.com/signup
   *   in the allocated profile/route via the gmail driver (non-sensitive
   *   autofill only), then stops in `waiting_user` for the operator to enter
   *   phone/verification code/password/CAPTCHA personally. No secret is
   *   accepted, stored, or logged here; 1 nick at a time.
   */
  async runGmailCreate(
    intakeId: string,
    options: { readonly dryRun?: boolean } = {},
  ): Promise<RunGmailCreateResult> {
    const intake = await this.intakeStore.get(intakeId);
    if (intake === null) {
      throw notFoundError(`Intake "${intakeId}" not found`);
    }
    const gmail = intake.gmail ?? null;
    if (gmail === null) {
      throw new StationError(
        'validation_error',
        'Phiên intake này không có bước gmail_create (Gmail đã có sẵn khi bắt đầu).',
        { statusCode: 400, errorType: 'invalid_request_error' },
      );
    }

    const dryRun = options.dryRun === true;
    const [mapDoc, allIntakes] = await Promise.all([
      this.safeLoadMap(),
      this.intakeStore.list(),
    ]);
    const allocated = await allocateChromeProfile({
      existingProfileDirectory: intake.profileDirectory,
      reloginMap: mapDoc,
      intakes: allIntakes,
      userDataDir: this.chromeUserDataDir,
      listDir: this.listProfileDir,
    });
    await this.intakeStore.update(intake.id, (current) => ({
      ...current,
      profileDirectory: allocated.profileDirectory,
    }));
    const launcherPlan = await ensureIntakeLauncher({
      slot: intake.slot,
      route: intake.route,
      profileDirectory: allocated.profileDirectory,
      profileNumber: allocated.profileNumber,
      debugPort: allocated.debugPort,
      tzRouteDir: this.tzRouteDir,
      chromeExecutable: mapDoc?.defaults.chromeExecutable,
    });
    const plan = buildGmailCreatePlan({
      gmail,
      route: launcherPlan.route,
      routeLabel: launcherPlan.routeLabel,
      mode: launcherPlan.mode,
      proxyUrl: launcherPlan.proxyUrl,
      timezone: launcherPlan.timezone,
      profileDirectory: launcherPlan.profileDirectory,
      debugPort: launcherPlan.debugPort,
      launcherPath: launcherPlan.launcherPath,
    });

    if (gmail.status === 'confirmed') {
      return { intake, dryRun, started: false, waitingUser: false, plan };
    }

    if (dryRun) {
      const updated = await this.intakeStore.update(intake.id, (current, nowIso) => ({
        ...current,
        profileDirectory: plan.profileDirectory,
        launcherPath: plan.launcherPath,
        lastError: null,
        status: 'in_progress',
        currentStep: 1,
        steps: patchStepRecord(current.steps, 1, {
          status: 'in_progress',
          detail:
            `[Dry-run gmail_create] Kế hoạch: url=${plan.url}, route=${plan.routeLabel}, ` +
            `proxy=${plan.proxyUrl ?? 'direct'}, tz=${plan.timezone}, ` +
            `profile=${plan.profileDirectory} (port ${plan.debugPort}), ` +
            `launcher=${plan.launcherPath ?? 'chrome_profile'}, ` +
            `autofill=${plan.autofillFields.join(',')}, manual=${plan.manualFields.join(',')}. ` +
            'Không mở Chrome.',
          updatedAt: nowIso,
        }),
      }));
      return {
        intake: updated ?? intake,
        dryRun: true,
        started: false,
        waitingUser: false,
        plan,
      };
    }

    if (this.gmailDriver === undefined) {
      throw new StationError(
        'validation_error',
        'Gmail create driver is not configured on this station',
        { statusCode: 400, errorType: 'invalid_request_error' },
      );
    }
    this.assertSingleDriverAvailable(intake.id);
    this.activeIntakeId = intake.id;
    try {
      const result = await this.gmailDriver.openSignup({
        jobId: intake.id,
        gmail: {
          displayName: gmail.displayName,
          username: gmail.username,
          birthDate: gmail.birthDate,
        },
        plan,
        chromeExecutable: this.chromeExecutable ?? mapDoc?.defaults.chromeExecutable,
      });
      const openedAt = this.clock().toISOString();
      const waiting = await this.intakeStore.update(intake.id, (current, nowIso) => ({
        ...current,
        profileDirectory: plan.profileDirectory,
        launcherPath: plan.launcherPath,
        lastError: null,
        status: 'waiting_user',
        currentStep: 1,
        gmail:
          current.gmail !== null && current.gmail !== undefined
            ? { ...current.gmail, status: 'waiting_user', openedAt }
            : current.gmail,
        steps: patchStepRecord(current.steps, 1, {
          status: 'waiting_user',
          detail: result.detail,
          updatedAt: nowIso,
        }),
      }));
      this.logger?.info('Gmail create waiting for operator sensitive fields', {
        intakeId: intake.id,
        profileDirectory: plan.profileDirectory,
        route: plan.route,
      });
      return {
        intake: waiting ?? intake,
        dryRun: false,
        started: true,
        waitingUser: true,
        plan,
      };
    } catch (error: unknown) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeReason = scrubSecretText(rawMsg, this.redactor, null);
      await this.intakeStore.update(intake.id, (current, nowIso) => ({
        ...current,
        status: 'failed',
        currentStep: 1,
        lastError: safeReason,
        steps: patchStepRecord(current.steps, 1, {
          status: 'failed',
          detail: safeReason,
          updatedAt: nowIso,
        }),
      }));
      throw error;
    } finally {
      if (this.activeIntakeId === intake.id) {
        this.activeIntakeId = null;
      }
    }
  }

  private assertSingleDriverAvailable(targetIntakeId: string): void {
    const reloginStatus = this.reloginService.getGlobalStatus();
    if (
      reloginStatus.running ||
      reloginStatus.activeJob !== null ||
      reloginStatus.queuedCount > 0
    ) {
      throw createDriverBusyError(
        'Đang có tác vụ Auto-Relogin hoạt động trên GUI driver; không thể chạy Intake song song.',
      );
    }

    if (this.activeIntakeId !== null) {
      if (this.activeIntakeId === targetIntakeId) {
        throw createDriverBusyError(
          `Phiên intake "${targetIntakeId}" đang chạy; vui lòng đợi hoặc poll trạng thái.`,
        );
      }
      throw createDriverBusyError(
        `Đang có phiên intake khác (${this.activeIntakeId}) chạy trên GUI driver; không thể chạy song song.`,
      );
    }
  }

  private async hasLinkedAccountInPool(accountId: string | null | undefined): Promise<boolean> {
    if (accountId === null || accountId === undefined || accountId.trim().length === 0) {
      return false;
    }
    const existing = await this.accountPool.getAccount(accountId);
    return existing !== null;
  }

  private async resolveVaultEntry(intake: IntakeRecord): Promise<VaultEntryRecord | null> {
    if (intake.vaultEntryId !== null) {
      const byId = await this.vaultStore.get(intake.vaultEntryId);
      if (byId !== null) {
        return byId;
      }
    }
    const entries = await this.vaultStore.list();
    const needle = intake.email.trim().toLowerCase();
    return entries.find((entry) => entry.email.trim().toLowerCase() === needle) ?? null;
  }

  private async executePipelineAsync(
    intakeId: string,
    plan: IntakeLauncherPlan,
    mapDoc: ReloginMapDocument | null,
  ): Promise<void> {
    let vaultPasswordForScrub: string | null = null;

    try {
      const intake = await this.intakeStore.get(intakeId);
      if (intake === null) {
        return;
      }

      const vaultEntry = await this.resolveVaultEntry(intake);
      vaultPasswordForScrub = vaultEntry?.password ?? null;
      if (vaultPasswordForScrub !== null && vaultPasswordForScrub.length > 0) {
        this.redactor.registerSecret(vaultPasswordForScrub);
      }

      let linkedAccountId = (await this.hasLinkedAccountInPool(intake.accountId))
        ? (intake.accountId ?? null)
        : null;

      if (linkedAccountId === null) {
        const mapping: ReloginSlotMapping = {
          slot: intake.slot,
          accountId: null,
          email: intake.email,
          mode: plan.mode,
          profileDirectory: plan.profileDirectory,
          launcherPath: plan.launcherPath,
          route: intake.route,
          proxyUrl: plan.proxyUrl,
          requiresEmailCode: false,
          manualReason: null,
        };

        const phaseState: { current: ReloginJobPhase } = { current: 'launching_browser' };
        let phaseUpdateChain: Promise<void> = Promise.resolve();

        const queuePhaseUpdate = (phase: ReloginJobPhase): void => {
          phaseState.current = phase;
          phaseUpdateChain = phaseUpdateChain
            .then(async () => {
              await this.applyExecutorPhaseUpdate(intakeId, phase, plan);
            })
            .catch(() => undefined);
        };

        const outcome = await this.executor.execute({
          jobId: intake.id,
          account: buildSyntheticAccountForExecutor(intake, plan),
          vaultEntry,
          mapping,
          mapDefaults: mapDoc?.defaults ?? null,
          onPhaseChange: queuePhaseUpdate,
        });

        await phaseUpdateChain;

        if (outcome.status === 'waiting_code' || outcome.status === 'manual') {
          const safeReason = scrubSecretText(
            outcome.reason,
            this.redactor,
            vaultPasswordForScrub,
          );
          const actionHint =
            outcome.status === 'waiting_code'
              ? `Vui lòng kiểm tra mã xác minh / xác nhận trên Chrome (${plan.profileDirectory}), xong bấm "Tiếp tục sau xác minh".`
              : `Vui lòng hoàn tất xác minh / captcha thủ công trên Chrome (${plan.profileDirectory}), xong bấm "Tiếp tục sau xác minh".`;
          const step5Detail = `${safeReason} ${actionHint}`.trim();

          await this.intakeStore.update(intakeId, (current, nowIso) => {
            let nextSteps = patchStepRecord(current.steps, 4, {
              status: 'completed',
              detail: `Đã mở ${plan.profileDirectory} (${plan.routeLabel})`,
              updatedAt: nowIso,
            });
            nextSteps = patchStepRecord(nextSteps, 5, {
              status: 'waiting_user',
              detail: step5Detail,
              updatedAt: nowIso,
            });
            return {
              ...current,
              status: 'waiting_user',
              currentStep: 5,
              lastError: null,
              steps: nextSteps,
            };
          });
          return;
        }

        if (outcome.status === 'failed') {
          const safeReason = scrubSecretText(
            outcome.reason,
            this.redactor,
            vaultPasswordForScrub,
          );
          const failedStep: IntakeStepNumber =
            phaseState.current === 'exporting_cookies'
              ? 6
              : phaseState.current === 'logging_in'
                ? 5
                : 4;

          await this.intakeStore.update(intakeId, (current, nowIso) => {
            const nextSteps = patchStepRecord(current.steps, failedStep, {
              status: 'failed',
              detail: safeReason,
              updatedAt: nowIso,
            });
            return {
              ...current,
              status: 'failed',
              currentStep: failedStep,
              lastError: safeReason,
              steps: nextSteps,
            };
          });
          return;
        }

        // cookies_exported -> Step 6: register cookie secrets, create account, link vault, append relogin-map
        for (const secretVal of extractCookieSecretValues(outcome.cookies)) {
          this.redactor.registerSecret(secretVal);
        }

        await this.intakeStore.update(intakeId, (current, nowIso) => {
          let nextSteps = patchStepRecord(current.steps, 4, {
            status: 'completed',
            detail: `Đã mở ${plan.profileDirectory} (${plan.routeLabel})`,
            updatedAt: nowIso,
          });
          nextSteps = patchStepRecord(nextSteps, 5, {
            status: 'completed',
            detail: 'Đã đăng nhập muse.ai và xuất cookie thành công',
            updatedAt: nowIso,
          });
          nextSteps = patchStepRecord(nextSteps, 6, {
            status: 'in_progress',
            detail: 'Đang tạo tài khoản trong Account Pool, gắn Vault & relogin-map.json...',
            updatedAt: nowIso,
          });
          return {
            ...current,
            status: 'in_progress',
            currentStep: 6,
            steps: nextSteps,
          };
        });

        const proxyId =
          intake.route === 'direct'
            ? DEFAULT_PROXY_ID
            : getProtonRouteDefinition(intake.route).proxyUrl;
        const createdAccount = await this.accountPool.importFromFields({
          ...outcome.cookies,
          label: intake.stationLabel,
          proxyId,
          videoCapable: true,
        });

        const hasExtraCookies = Object.keys(outcome.cookies).some(
          (key) => !NAMED_HATCH_COOKIE_KEYS.has(key),
        );
        if (hasExtraCookies) {
          await this.accountPool.updateAccount(createdAccount.id, {
            cookies: outcome.cookies,
          });
        }

        if (vaultEntry !== null) {
          await this.vaultStore.update(vaultEntry.id, {
            accountId: createdAccount.id,
          });
        }

        await upsertReloginMapSlot(this.reloginMapPath, {
          slot: intake.slot,
          accountId: createdAccount.id,
          email: intake.email,
          mode: plan.mode,
          profileDirectory: plan.profileDirectory,
          launcherPath: plan.launcherPath,
          route: intake.route === 'direct' ? 'la_direct' : intake.route,
          proxyUrl: plan.proxyUrl,
          requiresEmailCode: false,
          manualReason: null,
        });

        linkedAccountId = createdAccount.id;

        await this.intakeStore.update(intakeId, (current, nowIso) => {
          let nextSteps = patchStepRecord(current.steps, 6, {
            status: 'completed',
            detail: `Đã nạp tài khoản ${createdAccount.id} vào pool (${proxyId}), liên kết Vault & relogin-map.json`,
            updatedAt: nowIso,
          });
          nextSteps = patchStepRecord(nextSteps, 7, {
            status: 'in_progress',
            detail: 'Đang chạy AccountTester cookie test...',
            updatedAt: nowIso,
          });
          return {
            ...current,
            accountId: createdAccount.id,
            status: 'in_progress',
            currentStep: 7,
            steps: nextSteps,
          };
        });
      }

      if (linkedAccountId === null) {
        return;
      }

      // Step 7: Capability diagnostic (cookie first, then video only if cookie is OK)
      await this.runCapabilityStage(intakeId, linkedAccountId, vaultPasswordForScrub);
    } catch (error: unknown) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeReason = scrubSecretText(
        rawMsg.length > 0 ? rawMsg : 'Lỗi không mong đợi khi chạy Intake',
        this.redactor,
        vaultPasswordForScrub,
      );
      await this.intakeStore.update(intakeId, (current, nowIso) => {
        const failedStep = current.currentStep >= 4 ? current.currentStep : 4;
        const nextSteps = patchStepRecord(current.steps, failedStep, {
          status: 'failed',
          detail: safeReason,
          updatedAt: nowIso,
        });
        return {
          ...current,
          status: 'failed',
          lastError: safeReason,
          steps: nextSteps,
        };
      });
      this.logger?.error('Intake runner pipeline failed', {
        intakeId,
        error: safeReason,
      });
    } finally {
      vaultPasswordForScrub = null;
    }
  }

  private async applyExecutorPhaseUpdate(
    intakeId: string,
    phase: ReloginJobPhase,
    plan: IntakeLauncherPlan,
  ): Promise<void> {
    if (phase === 'launching_browser') {
      await this.intakeStore.update(intakeId, (current, nowIso) => ({
        ...current,
        status: 'in_progress',
        currentStep: 4,
        steps: patchStepRecord(current.steps, 4, {
          status: 'in_progress',
          detail: `Đang mở Chrome ${plan.profileDirectory} (${plan.routeLabel})...`,
          updatedAt: nowIso,
        }),
      }));
      return;
    }

    if (phase === 'logging_in') {
      await this.intakeStore.update(intakeId, (current, nowIso) => {
        let nextSteps = patchStepRecord(current.steps, 4, {
          status: 'completed',
          detail: `Đã mở ${plan.profileDirectory} (${plan.routeLabel})`,
          updatedAt: nowIso,
        });
        nextSteps = patchStepRecord(nextSteps, 5, {
          status: 'in_progress',
          detail: 'Đang kiểm tra / điền đăng nhập muse.ai...',
          updatedAt: nowIso,
        });
        return {
          ...current,
          status: 'in_progress',
          currentStep: 5,
          steps: nextSteps,
        };
      });
      return;
    }

    if (phase === 'exporting_cookies') {
      await this.intakeStore.update(intakeId, (current, nowIso) => {
        let nextSteps = patchStepRecord(current.steps, 5, {
          status: 'completed',
          detail: 'Đã đăng nhập muse.ai',
          updatedAt: nowIso,
        });
        nextSteps = patchStepRecord(nextSteps, 6, {
          status: 'in_progress',
          detail: 'Đang xuất cookie qua Cookie Editor (Ctrl+Shift+K)...',
          updatedAt: nowIso,
        });
        return {
          ...current,
          status: 'in_progress',
          currentStep: 6,
          steps: nextSteps,
        };
      });
    }
  }

  private async runCapabilityStage(
    intakeId: string,
    accountId: string,
    vaultPasswordForScrub: string | null,
  ): Promise<void> {
    await this.intakeStore.update(intakeId, (current, nowIso) => ({
      ...current,
      status: 'in_progress',
      currentStep: 7,
      steps: patchStepRecord(current.steps, 7, {
        status: 'in_progress',
        detail: 'Đang chạy AccountTester cookie test...',
        updatedAt: nowIso,
      }),
    }));

    const cookieResult = await this.accountTester.runTest(accountId, { kind: 'cookie' });
    const cookieTestedAt = this.clock().toISOString();
    const cookieClassification = cookieResult?.testLog.classification ?? 'error';

    if (cookieClassification !== 'ok') {
      const safeMsg = scrubSecretText(
        cookieResult?.testLog.message ?? 'Cookie test thất bại',
        this.redactor,
        vaultPasswordForScrub,
      );
      const capability: IntakeCapabilityRecord = {
        cookie: cookieClassification,
        video: null,
        videoCapable: cookieClassification === 'region_blocked' ? false : null,
        testedAt: cookieTestedAt,
      };
      if (cookieClassification === 'region_blocked') {
        await this.accountPool.updateAccount(accountId, { videoCapable: false });
      }
      await this.intakeStore.update(intakeId, (current, nowIso) => ({
        ...current,
        capability,
        status: 'failed',
        currentStep: 7,
        lastError: safeMsg,
        steps: patchStepRecord(current.steps, 7, {
          status: 'failed',
          detail: `Cookie test trả về ${cookieClassification}: ${safeMsg}`,
          updatedAt: nowIso,
        }),
      }));
      return;
    }

    await this.intakeStore.update(intakeId, (current, nowIso) => ({
      ...current,
      steps: patchStepRecord(current.steps, 7, {
        status: 'in_progress',
        detail: 'Cookie OK — đang chạy AccountTester video diagnostic test...',
        updatedAt: nowIso,
      }),
    }));

    const videoResult = await this.accountTester.runTest(accountId, { kind: 'video' });
    const videoTestedAt = this.clock().toISOString();
    const videoClassification = videoResult?.testLog.classification ?? 'error';

    if (videoClassification !== 'ok' && videoClassification !== 'region_blocked') {
      const safeMsg = scrubSecretText(
        videoResult?.testLog.message ?? 'Video diagnostic test thất bại',
        this.redactor,
        vaultPasswordForScrub,
      );
      const capability: IntakeCapabilityRecord = {
        cookie: 'ok',
        video: videoClassification,
        videoCapable: videoClassification === 'session_expired' ? null : false,
        testedAt: videoTestedAt,
      };
      if (videoClassification !== 'session_expired') {
        await this.accountPool.updateAccount(accountId, { videoCapable: false });
      }
      await this.intakeStore.update(intakeId, (current, nowIso) => ({
        ...current,
        capability,
        status: 'failed',
        currentStep: 7,
        lastError: safeMsg,
        steps: patchStepRecord(current.steps, 7, {
          status: 'failed',
          detail: `Video test trả về ${videoClassification}: ${safeMsg}`,
          updatedAt: nowIso,
        }),
      }));
      return;
    }

    const isVideoCapable = videoClassification === 'ok';
    await this.accountPool.updateAccount(accountId, { videoCapable: isVideoCapable });
    if (!isVideoCapable && (videoResult?.autoDisabled || videoResult?.account.enabled === false)) {
      // Region-blocked video accounts stay enabled in pool as image-only (no retry video/Reset).
      await this.accountPool.enableAccount(accountId);
    }

    const capability: IntakeCapabilityRecord = {
      cookie: 'ok',
      video: videoClassification,
      videoCapable: isVideoCapable,
      testedAt: videoTestedAt,
    };

    const capSummary = isVideoCapable
      ? 'Cookie OK · Video OK (video-capable)'
      : 'Cookie OK · Video region_blocked → image-only (không retry video/Reset)';

    await this.intakeStore.update(intakeId, (current, nowIso) => {
      const nameConfirmedInMuse =
        current.confirmedName !== null && current.museNameStatus === 'manual_confirmed';
      const nextMuseNameStatus = current.museNameStatus ?? 'pending';
      const nextStatus: IntakeStatus = nameConfirmedInMuse ? 'completed' : 'waiting_user';
      const step7Detail = nameConfirmedInMuse
        ? `${capSummary}. Đã duyệt tên "${current.confirmedName}" trong muse.ai.`
        : `${capSummary}. Tên đề xuất "${current.proposedName}" đang chờ Đại Ka đặt tên trong muse.ai và duyệt ở Bước 7.`;

      return {
        ...current,
        capability,
        museNameStatus: nextMuseNameStatus,
        status: nextStatus,
        currentStep: 7,
        lastError: null,
        completedAt: nameConfirmedInMuse ? nowIso : null,
        steps: patchStepRecord(current.steps, 7, {
          status: nameConfirmedInMuse ? 'completed' : 'waiting_user',
          detail: step7Detail,
          updatedAt: nowIso,
        }),
      };
    });
  }

  private async safeLoadMap(): Promise<ReloginMapDocument | null> {
    try {
      return await this.mapLoader(this.reloginMapPath);
    } catch (error: unknown) {
      this.logger?.warn('Failed to load relogin-map.json during intake run', { error });
      return null;
    }
  }
}
