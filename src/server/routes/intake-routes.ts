import { StationError, notFoundError, validationError } from '../../errors/station-error.ts';
import {
  buildGmailCreateRecord,
  validateGmailCreateInput,
} from '../../intake/gmail-create.ts';
import type { IntakeRunnerService } from '../../intake/intake-runner.ts';
import {
  buildSelectedRouteWarning,
  computeRouteAllocation,
  formatStationAccountLabel,
  getProtonRouteDefinition,
  normalizeProtonRouteId,
  suggestNextSlotAndName,
  type NextSlotSuggestion,
  type RouteAllocationSnapshot,
} from '../../intake/route-allocator.ts';
import type { StationLogger } from '../../logger.ts';
import type { AccountPool, Clock } from '../../pool/account-pool.ts';
import type { EgressRouter } from '../../proxy/egress-router.ts';
import {
  INTAKE_STEP_DEFINITIONS,
  type IntakeRecord,
  type IntakeStepNumber,
  type IntakeStepRecord,
  type IntakeStore,
  buildInitialIntakeSteps,
} from '../../storage/intake-store.ts';
import type { VaultEntryRecord, VaultStore } from '../../storage/vault-store.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { RouteRegistrar } from './account-routes.ts';

const MAX_EMAIL_LENGTH = 254;
const MAX_PASSWORD_LENGTH = 1024;
const MAX_NAME_LENGTH = 80;
const MAX_SLOT_LENGTH = 24;
const MAX_STEP_NOTE_LENGTH = 300;

/** Dependencies injected into {@link registerIntakeRoutes}. */
export interface IntakeRoutesDependencies {
  readonly intakeStore: IntakeStore;
  readonly vaultStore: VaultStore;
  readonly accountPool: AccountPool;
  readonly egressRouter: EgressRouter;
  readonly intakeRunner?: IntakeRunnerService;
  readonly logger?: StationLogger;
  readonly clock?: Clock;
}

/** Public masked Vault summary returned alongside an intake start response (never contains password). */
export interface IntakeVaultSummary {
  readonly id: string;
  readonly label: string;
  readonly email: string;
  readonly hasPassword: boolean;
  readonly createdAt: string;
}

/** JSON response payload returned by `GET /admin/api/intake`. */
export interface IntakeListResponse {
  readonly intakes: IntakeRecord[];
  readonly total: number;
  readonly routeAllocation: RouteAllocationSnapshot;
  readonly dailyCreatedCount: number;
  readonly todayDate: string;
  readonly dailyLimitReminder: string;
  readonly nextSuggestion: NextSlotSuggestion;
}

/** JSON response payload returned by `GET /admin/api/intake/:id`. */
export interface IntakeDetailResponse {
  readonly intake: IntakeRecord;
  readonly routeAllocation: RouteAllocationSnapshot;
}

/** JSON response payload returned by `POST /admin/api/intake/start-gmail`. */
export interface IntakeStartGmailResponse {
  readonly intake: IntakeRecord;
  readonly routeAllocation: RouteAllocationSnapshot;
}

/** JSON response payload returned by `POST /admin/api/intake/start`. */
export interface IntakeStartResponse {
  readonly intake: IntakeRecord;
  readonly vaultEntry: IntakeVaultSummary;
  readonly routeAllocation: RouteAllocationSnapshot;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateEmail(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw validationError('Field "email" is required and must be a string', { param: 'email' });
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    throw validationError('Field "email" must not be empty', { param: 'email' });
  }
  if (trimmed.length > MAX_EMAIL_LENGTH) {
    throw validationError(`Field "email" must be at most ${MAX_EMAIL_LENGTH} characters`, {
      param: 'email',
    });
  }
  if (!trimmed.includes('@') || trimmed.startsWith('@') || trimmed.endsWith('@')) {
    throw validationError('Field "email" must be a valid email address', { param: 'email' });
  }
  return trimmed;
}

function validateWriteOnlyPassword(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  if (typeof raw !== 'string') {
    throw validationError('Field "password" must be a string or null', { param: 'password' });
  }
  if (raw.length > MAX_PASSWORD_LENGTH) {
    throw validationError(`Field "password" must be at most ${MAX_PASSWORD_LENGTH} characters`, {
      param: 'password',
    });
  }
  return raw;
}

function validateConfirmedName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw validationError('Field "name" is required and must be a string', { param: 'name' });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw validationError('Field "name" must not be empty', { param: 'name' });
  }
  if (trimmed.length > MAX_NAME_LENGTH) {
    throw validationError(`Field "name" must be at most ${MAX_NAME_LENGTH} characters`, {
      param: 'name',
    });
  }
  return trimmed;
}

function validateOptionalSlot(raw: unknown, fallback: string): string {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== 'string') {
    throw validationError('Field "slot" must be a string', { param: 'slot' });
  }
  const trimmed = raw.trim().toUpperCase();
  if (trimmed.length === 0 || trimmed.length > MAX_SLOT_LENGTH) {
    throw validationError(`Field "slot" must be 1-${MAX_SLOT_LENGTH} characters`, { param: 'slot' });
  }
  if (!/^MUSE\d{1,4}$/.test(trimmed)) {
    throw validationError('Field "slot" must match format MUSE## (e.g. MUSE11)', { param: 'slot' });
  }
  return trimmed;
}

function parseStepNumber(raw: unknown, currentStep: IntakeStepNumber): IntakeStepNumber {
  if (raw === undefined) {
    const next = Math.min(7, currentStep + 1);
    if (next === 1 || next === 2 || next === 3 || next === 4 || next === 5 || next === 6 || next === 7) {
      return next;
    }
    return 7;
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 7) {
    throw validationError('Field "step" must be an integer between 1 and 7', { param: 'step' });
  }
  if (raw === 1 || raw === 2 || raw === 3 || raw === 4 || raw === 5 || raw === 6 || raw === 7) {
    return raw;
  }
  return 7;
}

function validateOptionalNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw validationError('Field "note" must be a string', { param: 'note' });
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_STEP_NOTE_LENGTH) {
    throw validationError(`Field "note" must be at most ${MAX_STEP_NOTE_LENGTH} characters`, {
      param: 'note',
    });
  }
  return trimmed.length > 0 ? trimmed : null;
}

function buildStepsForTarget(
  existingSteps: readonly IntakeStepRecord[],
  targetStep: IntakeStepNumber,
  nowIso: string,
  options: { readonly completeFinal: boolean; readonly note: string | null },
): IntakeStepRecord[] {
  const existingByStep = new Map(existingSteps.map((item) => [item.step, item]));
  return INTAKE_STEP_DEFINITIONS.map((def) => {
    const prev = existingByStep.get(def.step);
    if (def.step < targetStep) {
      return {
        ...def,
        status: 'completed',
        detail: prev?.detail ?? 'Đã hoàn tất bước khung',
        updatedAt: prev?.updatedAt ?? nowIso,
      };
    }
    if (def.step === targetStep) {
      if (targetStep === 5) {
        return {
          ...def,
          status: 'waiting_user',
          detail: options.note ?? 'Đang chờ Đại Ka bấm xác minh đăng nhập (Google/Meta)',
          updatedAt: nowIso,
        };
      }
      if (targetStep === 7 && !options.completeFinal) {
        return {
          ...def,
          status: 'in_progress',
          detail: options.note ?? 'Chờ duyệt tên Gà Con và hoàn tất kiểm tra',
          updatedAt: nowIso,
        };
      }
      return {
        ...def,
        status: 'completed',
        detail: options.note ?? prev?.detail ?? 'Đã hoàn tất bước khung (GĐ1)',
        updatedAt: nowIso,
      };
    }
    return {
      ...def,
      status: 'pending',
      detail: null,
      updatedAt: null,
    };
  });
}

function toVaultSummary(record: VaultEntryRecord): IntakeVaultSummary {
  return {
    id: record.id,
    label: record.label,
    email: record.email,
    hasPassword: record.password !== null && record.password.length > 0,
    createdAt: record.createdAt,
  };
}

/**
 * Registers admin-only Intake Wizard endpoints (Stage 1 + Stage 2 runner):
 * - `GET /admin/api/intake`
 * - `GET /admin/api/intake/:id`
 * - `POST /admin/api/intake/start`
 * - `POST /admin/api/intake/start-gmail` (gmail_create, non-sensitive only)
 * - `POST /admin/api/intake/:id/gmail-run`
 * - `POST /admin/api/intake/:id/gmail-confirm`
 * - `POST /admin/api/intake/:id/run`
 * - `POST /admin/api/intake/:id/resume`
 * - `POST /admin/api/intake/:id/confirm-name`
 * - `POST /admin/api/intake/:id/advance`
 * - `DELETE /admin/api/intake/:id`
 */
export function registerIntakeRoutes(
  registrar: RouteRegistrar,
  deps: IntakeRoutesDependencies,
): void {
  const clock: Clock = deps.clock ?? (() => new Date());

  const loadAllocationContext = async () => {
    const [accounts, vaultEntries, intakes] = await Promise.all([
      deps.accountPool.listAccounts(),
      deps.vaultStore.list(),
      deps.intakeStore.list(),
    ]);
    const routeAllocation = computeRouteAllocation({
      accounts,
      vaultEntries,
      intakes,
      egressRouter: deps.egressRouter,
    });
    const nextSuggestion = suggestNextSlotAndName({
      accounts,
      vaultEntries,
      intakes,
    });
    return { accounts, vaultEntries, intakes, routeAllocation, nextSuggestion };
  };


  /**
   * Confirms the operator finished creating the Gmail personally on the VPS
   * screen, then moves to the existing vault step: password (if supplied) is
   * written write-only to Vault, never stored on the intake record or logged.
   */
  const confirmGmailCreated = async (
    id: string,
    body: Record<string, unknown>,
  ): Promise<IntakeRecord> => {
    const existing = await deps.intakeStore.get(id);
    if (existing === null) {
      throw notFoundError(`Intake "${id}" not found`);
    }
    const gmail = existing.gmail ?? null;
    if (gmail === null) {
      throw validationError('Phiên intake này không có bước gmail_create để xác nhận.');
    }
    if (gmail.status === 'confirmed' && existing.vaultEntryId !== null) {
      return existing;
    }
    const finalEmail =
      body['email'] !== undefined && body['email'] !== null && body['email'] !== ''
        ? validateEmail(body['email'])
        : gmail.email;
    const password = validateWriteOnlyPassword(body['password']);
    if (password !== null && password.length > 0) {
      deps.logger?.redactor.registerSecret(password);
    }
    const nowDate = clock();
    const createdDate = nowDate.toISOString().slice(0, 10);

    let vaultEntryId = existing.vaultEntryId;
    let hasPassword = existing.hasPassword;
    if (vaultEntryId === null) {
      const vaultEntry = await deps.vaultStore.create({
        label: existing.slot,
        email: finalEmail,
        password,
        accountId: null,
        note: `Intake gmail_create route:${existing.route} | created:${createdDate}`,
      });
      vaultEntryId = vaultEntry.id;
      hasPassword = password !== null && password.length > 0;
    } else if (password !== null && password.length > 0) {
      await deps.vaultStore.update(vaultEntryId, { email: finalEmail, password });
      hasPassword = true;
    }

    const routeDef = getProtonRouteDefinition(existing.route);
    const updated = await deps.intakeStore.update(id, (current, nowIso) => {
      const steps = current.steps.map((stepRecord) => {
        if (stepRecord.step === 1) {
          return {
            ...stepRecord,
            status: 'completed' as const,
            detail: `Đại Ka đã xác nhận Gmail ${finalEmail} tạo xong (SĐT/mã/mật khẩu/CAPTCHA nhập tay trên VPS, Station không lưu)`,
            updatedAt: nowIso,
          };
        }
        if (stepRecord.step === 2) {
          return {
            ...stepRecord,
            status: 'completed' as const,
            detail: `Đã ghi Vault (${vaultEntryId}, write-only)`,
            updatedAt: nowIso,
          };
        }
        if (stepRecord.step === 3) {
          return {
            ...stepRecord,
            status: 'completed' as const,
            detail: `Đã gán route ${routeDef.label}`,
            updatedAt: nowIso,
          };
        }
        return stepRecord;
      });
      const finalUsername = finalEmail.endsWith('@gmail.com')
        ? finalEmail.slice(0, -'@gmail.com'.length)
        : (current.gmail?.username ?? gmail.username);
      return {
        ...current,
        email: finalEmail,
        vaultEntryId,
        hasPassword,
        stationLabel: formatStationAccountLabel(current.slot, finalEmail),
        status: 'in_progress',
        currentStep: 4,
        lastError: null,
        gmail:
          current.gmail !== null && current.gmail !== undefined
            ? {
                ...current.gmail,
                username: finalUsername,
                email: finalEmail,
                status: 'confirmed' as const,
                confirmedAt: nowIso,
              }
            : current.gmail,
        steps,
      };
    });
    if (updated === null) {
      throw notFoundError(`Intake "${id}" not found`);
    }
    deps.logger?.info('Gmail create confirmed; intake moved to vault/nick step', {
      intakeId: id,
      email: finalEmail,
      route: existing.route,
      slot: existing.slot,
    });
    return updated;
  };

  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/intake',
    handler: async (ctx) => {
      const { intakes, routeAllocation, nextSuggestion } = await loadAllocationContext();
      const todayDate = clock().toISOString().slice(0, 10);
      const dailyCreatedCount = intakes.filter((item) => item.createdDate === todayDate).length;
      const payload: IntakeListResponse = {
        intakes,
        total: intakes.length,
        routeAllocation,
        dailyCreatedCount,
        todayDate,
        dailyLimitReminder:
          'Nhắc nhở: tối đa 1 nick/ngày để tránh Google/Meta đánh dấu lạm dụng.',
        nextSuggestion,
      };
      sendJson(ctx.res, 200, payload);
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/intake/:id',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const [intake, { routeAllocation }] = await Promise.all([
        deps.intakeStore.get(id),
        loadAllocationContext(),
      ]);
      if (intake === null) {
        throw notFoundError(`Intake "${id}" not found`);
      }
      const payload: IntakeDetailResponse = {
        intake,
        routeAllocation,
      };
      sendJson(ctx.res, 200, payload);
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/intake/start',
    handler: async (ctx) => {
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: false,
      });
      if (!isPlainRecord(body)) {
        throw validationError('Request body must be a JSON object');
      }

      const email = validateEmail(body['email']);
      const password = validateWriteOnlyPassword(body['password']);
      if (password !== null && password.length > 0) {
        deps.logger?.redactor.registerSecret(password);
      }

      const preContext = await loadAllocationContext();
      const selectedRoute =
        body['route'] !== undefined && body['route'] !== null && body['route'] !== ''
          ? normalizeProtonRouteId(body['route'])
          : preContext.routeAllocation.recommendedRoute;

      const selectedRouteDef = getProtonRouteDefinition(selectedRoute);
      const routeWarning = buildSelectedRouteWarning(preContext.routeAllocation, selectedRoute);
      const nowDate = clock();
      const nowIso = nowDate.toISOString();
      const createdDate = nowIso.slice(0, 10);

      const { slot, proposedName } = preContext.nextSuggestion;
      const stationLabel = formatStationAccountLabel(slot, email);

      const vaultEntry = await deps.vaultStore.create({
        label: slot,
        email,
        password,
        accountId: null,
        note: `Intake route:${selectedRoute} | created:${createdDate}`,
      });

      let createdIntake: IntakeRecord;
      try {
        createdIntake = await deps.intakeStore.create({
          email,
          vaultEntryId: vaultEntry.id,
          hasPassword: password !== null && password.length > 0,
          route: selectedRoute,
          routeRecommended: preContext.routeAllocation.recommendedRoute,
          routeWarning,
          slot,
          proposedName,
          confirmedName: null,
          stationLabel,
          status: 'in_progress',
          currentStep: 4,
          steps: buildInitialIntakeSteps(nowIso, {
            routeLabel: selectedRouteDef.label,
            vaultEntryId: vaultEntry.id,
          }),
          createdDate,
        });
      } catch (error: unknown) {
        await deps.vaultStore.remove(vaultEntry.id).catch(() => undefined);
        throw error;
      }

      deps.logger?.info('Created intake record (Stage 1 frame)', {
        intakeId: createdIntake.id,
        email,
        route: selectedRoute,
        recommendedRoute: preContext.routeAllocation.recommendedRoute,
        slot,
        createdDate,
      });

      const postContext = await loadAllocationContext();
      const responsePayload: IntakeStartResponse = {
        intake: createdIntake,
        vaultEntry: toVaultSummary(vaultEntry),
        routeAllocation: postContext.routeAllocation,
      };
      sendJson(ctx.res, 201, responsePayload);
    },
  });


  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/intake/start-gmail',
    handler: async (ctx) => {
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: false,
      });
      if (!isPlainRecord(body)) {
        throw validationError('Request body must be a JSON object');
      }
      // Rejects any password/phone/OTP/CAPTCHA field: sensitive entry is
      // done personally by the operator on the VPS screen only.
      const gmailInput = validateGmailCreateInput(body);
      const gmail = buildGmailCreateRecord(gmailInput);

      const preContext = await loadAllocationContext();
      const selectedRoute =
        body['route'] !== undefined && body['route'] !== null && body['route'] !== ''
          ? normalizeProtonRouteId(body['route'])
          : preContext.routeAllocation.recommendedRoute;
      const selectedRouteDef = getProtonRouteDefinition(selectedRoute);
      const routeWarning = buildSelectedRouteWarning(preContext.routeAllocation, selectedRoute);
      const nowIso = clock().toISOString();
      const createdDate = nowIso.slice(0, 10);
      const { slot, proposedName } = preContext.nextSuggestion;

      const createdIntake = await deps.intakeStore.create({
        email: gmail.email,
        vaultEntryId: null,
        hasPassword: false,
        route: selectedRoute,
        routeRecommended: preContext.routeAllocation.recommendedRoute,
        routeWarning,
        slot,
        proposedName,
        confirmedName: null,
        stationLabel: formatStationAccountLabel(slot, gmail.email),
        status: 'in_progress',
        currentStep: 1,
        steps: buildInitialIntakeSteps(nowIso, {
          routeLabel: selectedRouteDef.label,
          vaultEntryId: null,
          gmailPending: true,
          gmailEmail: gmail.email,
        }),
        createdDate,
        gmail,
      });

      deps.logger?.info('Created intake record (gmail_create pending)', {
        intakeId: createdIntake.id,
        email: gmail.email,
        route: selectedRoute,
        slot,
        createdDate,
      });

      const postContext = await loadAllocationContext();
      const responsePayload: IntakeStartGmailResponse = {
        intake: createdIntake,
        routeAllocation: postContext.routeAllocation,
      };
      sendJson(ctx.res, 201, responsePayload);
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/intake/:id/gmail-run',
    handler: async (ctx) => {
      if (deps.intakeRunner === undefined) {
        throw validationError('Intake runner service is not configured on this station');
      }
      const id = ctx.params['id'] ?? '';
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: true,
      });
      if (body !== undefined && !isPlainRecord(body)) {
        throw validationError('Request body must be a JSON object');
      }
      const rawDryRun = body?.['dryRun'];
      if (rawDryRun !== undefined && typeof rawDryRun !== 'boolean') {
        throw validationError('Field "dryRun" must be a boolean', { param: 'dryRun' });
      }
      const result = await deps.intakeRunner.runGmailCreate(id, {
        dryRun: rawDryRun === true,
      });
      sendJson(ctx.res, 200, result);
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/intake/:id/gmail-confirm',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: true,
      });
      if (body !== undefined && !isPlainRecord(body)) {
        throw validationError('Request body must be a JSON object');
      }
      const intake = await confirmGmailCreated(id, body ?? {});
      sendJson(ctx.res, 200, { intake });
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/intake/:id/confirm-name',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: false,
      });
      if (!isPlainRecord(body)) {
        throw validationError('Request body must be a JSON object');
      }

      const name = validateConfirmedName(body['name']);
      const rawMuseNameApplied = body['museNameApplied'];
      if (rawMuseNameApplied !== undefined && typeof rawMuseNameApplied !== 'boolean') {
        throw validationError('Field "museNameApplied" must be a boolean', {
          param: 'museNameApplied',
        });
      }
      const museNameApplied = rawMuseNameApplied === true;

      const updated = await deps.intakeStore.update(id, (existing, nowIso) => {
        const nextSlot = validateOptionalSlot(body['slot'], existing.slot);
        const nextStationLabel = formatStationAccountLabel(nextSlot, existing.email);
        const shouldCompleteStep7 = existing.currentStep >= 7 || body['complete'] === true;
        const nextMuseNameStatus = museNameApplied
          ? 'manual_confirmed'
          : existing.museNameStatus === 'manual_confirmed'
            ? 'manual_confirmed'
            : 'pending';

        const nextSteps: IntakeStepRecord[] = existing.steps.map((stepRecord) => {
          if (stepRecord.step === 7 && shouldCompleteStep7) {
            return {
              ...stepRecord,
              status: 'completed',
              detail:
                nextMuseNameStatus === 'manual_confirmed'
                  ? `Đã duyệt tên "${name}" (${nextStationLabel}) — đã xác nhận đặt tên trong muse.ai`
                  : `Đã duyệt tên "${name}" (${nextStationLabel}) — tên trong muse.ai vẫn pending`,
              updatedAt: nowIso,
            };
          }
          return stepRecord;
        });

        return {
          ...existing,
          slot: nextSlot,
          proposedName: name,
          confirmedName: name,
          stationLabel: nextStationLabel,
          museNameStatus: nextMuseNameStatus,
          status: shouldCompleteStep7 ? 'completed' : existing.status,
          completedAt: shouldCompleteStep7 ? nowIso : existing.completedAt,
          steps: nextSteps,
        };
      });

      if (updated === null) {
        throw notFoundError(`Intake "${id}" not found`);
      }

      if (updated.vaultEntryId !== null) {
        await deps.vaultStore.update(updated.vaultEntryId, {
          label: updated.slot,
        });
      }

      if (updated.accountId !== null && updated.accountId !== undefined) {
        await deps.accountPool
          .updateAccount(updated.accountId, {
            label: updated.stationLabel,
          })
          .catch(() => undefined);
      }

      sendJson(ctx.res, 200, { intake: updated });
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/intake/:id/run',
    handler: async (ctx) => {
      if (deps.intakeRunner === undefined) {
        throw validationError('Intake runner service is not configured on this station');
      }
      const id = ctx.params['id'] ?? '';
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: true,
      });
      if (body !== undefined && !isPlainRecord(body)) {
        throw validationError('Request body must be a JSON object');
      }
      const rawDryRun = body?.['dryRun'];
      if (rawDryRun !== undefined && typeof rawDryRun !== 'boolean') {
        throw validationError('Field "dryRun" must be a boolean', { param: 'dryRun' });
      }
      const result = await deps.intakeRunner.runIntake(id, {
        dryRun: rawDryRun === true,
      });
      sendJson(ctx.res, result.started ? 202 : 200, result);
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/intake/:id/resume',
    handler: async (ctx) => {
      if (deps.intakeRunner === undefined) {
        throw validationError('Intake runner service is not configured on this station');
      }
      const id = ctx.params['id'] ?? '';
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: true,
      });
      if (body !== undefined && !isPlainRecord(body)) {
        throw validationError('Request body must be a JSON object');
      }
      const existing = await deps.intakeStore.get(id);
      if (
        existing !== null &&
        existing.gmail !== null &&
        existing.gmail !== undefined &&
        existing.gmail.status !== 'confirmed'
      ) {
        if (body?.['gmailConfirmed'] === true) {
          const intake = await confirmGmailCreated(id, body);
          sendJson(ctx.res, 200, {
            intake,
            dryRun: false,
            started: false,
            alreadyCompleted: false,
            waitingUser: false,
            plan: null,
          });
          return;
        }
        throw validationError(
          'Gmail chưa xác nhận tạo xong. Hoàn tất SĐT/mã/mật khẩu/CAPTCHA trên VPS rồi ' +
            'bấm "Xác nhận Gmail đã tạo" (gmail-confirm) trước khi tiếp tục nạp nick.',
        );
      }
      const result = await deps.intakeRunner.runIntake(id, { dryRun: false });
      sendJson(ctx.res, result.started ? 202 : 200, result);
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/intake/:id/advance',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: true,
      });
      if (body !== undefined && !isPlainRecord(body)) {
        throw validationError('Request body must be a JSON object');
      }
      const recordBody = body ?? {};
      const note = validateOptionalNote(recordBody['note']);
      const completeFlag = recordBody['complete'] === true;

      const updated = await deps.intakeStore.update(id, (existing, nowIso) => {
        const targetStep = parseStepNumber(recordBody['step'], existing.currentStep);
        const completeFinal =
          targetStep === 7 && (completeFlag || existing.confirmedName !== null);
        const nextSteps = buildStepsForTarget(existing.steps, targetStep, nowIso, {
          completeFinal,
          note,
        });
        const nextStatus =
          targetStep === 5
            ? 'waiting_user'
            : completeFinal
              ? 'completed'
              : 'in_progress';

        return {
          ...existing,
          status: nextStatus,
          currentStep: targetStep,
          steps: nextSteps,
          completedAt: completeFinal ? nowIso : null,
        };
      });

      if (updated === null) {
        throw notFoundError(`Intake "${id}" not found`);
      }

      sendJson(ctx.res, 200, { intake: updated });
    },
  });

  registrar.registerRoute({
    method: 'DELETE',
    pattern: '/admin/api/intake/:id',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      if (deps.intakeRunner?.isIntakeActive(id)) {
        throw new StationError(
          'idempotency_conflict',
          `Phiên intake "${id}" đang chạy trên GUI driver; không thể xóa lúc này.`,
          {
            statusCode: 409,
            errorType: 'conflict_error',
          },
        );
      }
      const deleteVaultParam = ctx.url.searchParams.get('deleteVault');
      const shouldDeleteVault = deleteVaultParam === '1' || deleteVaultParam === 'true';

      const removed = await deps.intakeStore.remove(id);
      if (removed === null) {
        throw notFoundError(`Intake "${id}" not found`);
      }

      let deletedVaultEntryId: string | null = null;
      if (shouldDeleteVault && removed.vaultEntryId !== null) {
        const removedVault = await deps.vaultStore.remove(removed.vaultEntryId);
        if (removedVault !== null) {
          deletedVaultEntryId = removedVault.id;
        }
      }

      sendJson(ctx.res, 200, {
        deleted: true,
        id: removed.id,
        deletedVaultEntryId,
      });
    },
  });
}
