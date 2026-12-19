import crypto from 'node:crypto';

import { validationError } from '../errors/station-error.ts';
import type { GmailCreateRecord } from '../intake/gmail-create.ts';
import type { Clock } from '../pool/account-pool.ts';
import { JsonStore, type JsonStoreFs } from './json-store.ts';

const INTAKE_ID_BYTES = 8;

/** Maximum number of intake records retained in `storage/intake.json`. */
export const MAX_INTAKE_ENTRIES = 100;

/** Canonical identifiers for the 4 Proton egress routes supported by Intake Wizard. */
export type ProtonRouteId = 'direct' | 'vancouver' | 'tokyo' | 'singapore';

/** Overall lifecycle status of an intake onboarding record. */
export type IntakeStatus = 'in_progress' | 'waiting_user' | 'completed' | 'failed';

/** Execution status of an individual step (1–7) inside an intake record. */
export type IntakeStepStatus =
  | 'pending'
  | 'in_progress'
  | 'waiting_user'
  | 'completed'
  | 'failed';

/** Valid step numbers in the 7-step Intake Wizard flow. */
export type IntakeStepNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** Persisted descriptor for one step in an intake's 7-step checklist. */
export interface IntakeStepRecord {
  readonly step: IntakeStepNumber;
  readonly key: string;
  readonly title: string;
  readonly actor: string;
  readonly status: IntakeStepStatus;
  readonly detail: string | null;
  readonly updatedAt: string | null;
}

/** Diagnostic capability summary recorded at Step 7 of an Intake Wizard session. */
export interface IntakeCapabilityRecord {
  readonly cookie: string;
  readonly video: string | null;
  readonly videoCapable: boolean | null;
  readonly testedAt: string;
}

/** Manual muse.ai display-name confirmation status. */
export type IntakeMuseNameStatus = 'pending' | 'manual_confirmed';

/**
 * Secret-free persisted intake record stored in `storage/intake.json`.
 * Passwords are NEVER stored here (written write-only to `storage/vault.json`).
 */
export interface IntakeRecord {
  readonly id: string;
  readonly email: string;
  readonly vaultEntryId: string | null;
  readonly hasPassword: boolean;
  readonly route: ProtonRouteId;
  readonly routeRecommended: ProtonRouteId;
  readonly routeWarning: string | null;
  readonly slot: string;
  readonly proposedName: string;
  readonly confirmedName: string | null;
  readonly stationLabel: string;
  readonly status: IntakeStatus;
  readonly currentStep: IntakeStepNumber;
  readonly steps: IntakeStepRecord[];
  readonly createdDate: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly profileDirectory?: string | null;
  readonly launcherPath?: string | null;
  readonly accountId?: string | null;
  readonly capability?: IntakeCapabilityRecord | null;
  readonly museNameStatus?: IntakeMuseNameStatus | null;
  readonly lastError?: string | null;
  /** Non-sensitive `gmail_create` step state; absent on pre-gmail-step records. */
  readonly gmail?: GmailCreateRecord | null;
}

/** Top-level JSON envelope persisted in `storage/intake.json`. */
export interface IntakeStoreDocument {
  readonly version: 1;
  readonly entries: IntakeRecord[];
}

/** Input payload accepted by {@link IntakeStore.create}. */
export interface CreateIntakeRecordInput {
  readonly email: string;
  readonly vaultEntryId: string | null;
  readonly hasPassword: boolean;
  readonly route: ProtonRouteId;
  readonly routeRecommended: ProtonRouteId;
  readonly routeWarning: string | null;
  readonly slot: string;
  readonly proposedName: string;
  readonly confirmedName?: string | null;
  readonly stationLabel: string;
  readonly status?: IntakeStatus;
  readonly currentStep?: IntakeStepNumber;
  readonly steps: IntakeStepRecord[];
  readonly createdDate: string;
  readonly profileDirectory?: string | null;
  readonly launcherPath?: string | null;
  readonly accountId?: string | null;
  readonly capability?: IntakeCapabilityRecord | null;
  readonly museNameStatus?: IntakeMuseNameStatus | null;
  readonly lastError?: string | null;
  readonly gmail?: GmailCreateRecord | null;
}

/** Configuration options for constructing an {@link IntakeStore}. */
export interface IntakeStoreOptions {
  readonly filePath: string;
  readonly clock?: Clock;
  readonly fsOps?: JsonStoreFs;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly renameMaxAttempts?: number;
  readonly renameBaseDelayMs?: number;
}

/** Canonical metadata definitions for the 7 Intake Wizard steps. */
export const INTAKE_STEP_DEFINITIONS: ReadonlyArray<{
  readonly step: IntakeStepNumber;
  readonly key: string;
  readonly title: string;
  readonly actor: string;
}> = [
  {
    step: 1,
    key: 'gmail_create',
    title: 'Tạo Gmail (gmail_create)',
    actor: 'Station mở signup / Đại Ka nhập SĐT-mã-mật khẩu-CAPTCHA',
  },
  {
    step: 2,
    key: 'save_vault',
    title: 'Nhập Wizard & lưu Vault (write-only)',
    actor: 'Đại Ka / Station',
  },
  {
    step: 3,
    key: 'assign_route',
    title: 'Gán route Proton cố định',
    actor: 'Station tự động',
  },
  {
    step: 4,
    key: 'open_chrome',
    title: 'Mở profile Chrome đúng route',
    actor: 'Station (GĐ2)',
  },
  {
    step: 5,
    key: 'login_muse',
    title: 'Đăng nhập muse.ai (chờ xác minh)',
    actor: 'Đại Ka xác minh',
  },
  {
    step: 6,
    key: 'import_cookie',
    title: 'Lấy cookie & nạp Account Pool',
    actor: 'Station (GĐ2/3)',
  },
  {
    step: 7,
    key: 'test_and_name',
    title: 'Test khả năng, đặt tên Gà Con & bật pool',
    actor: 'Station / Đại Ka duyệt tên',
  },
];

function createEmptyDocument(): IntakeStoreDocument {
  return {
    version: 1,
    entries: [],
  };
}

function generateUniqueIntakeId(existingIds: ReadonlySet<string>): string {
  let candidate = `int_${crypto.randomBytes(INTAKE_ID_BYTES).toString('hex')}`;
  while (existingIds.has(candidate)) {
    candidate = `int_${crypto.randomBytes(INTAKE_ID_BYTES).toString('hex')}`;
  }
  return candidate;
}

/** Builds the initial 7-step checklist immediately after `POST /admin/api/intake/start`. */
export function buildInitialIntakeSteps(
  nowIso: string,
  details: {
    readonly routeLabel: string;
    readonly vaultEntryId: string | null;
    /** True when the intake starts before the Gmail exists (`gmail_create`). */
    readonly gmailPending?: boolean;
    readonly gmailEmail?: string;
  },
): IntakeStepRecord[] {
  return INTAKE_STEP_DEFINITIONS.map((def) => {
    if (def.step === 1) {
      if (details.gmailPending === true) {
        return {
          ...def,
          status: 'pending',
          detail:
            `Chưa tạo Gmail ${details.gmailEmail ?? ''} — bấm "Mở trang đăng ký Gmail" ` +
            'để Station mở accounts.google.com/signup đúng profile/route, Đại Ka tự nhập ' +
            'SĐT/mã xác thực/mật khẩu/CAPTCHA.',
          updatedAt: nowIso,
        };
      }
      return {
        ...def,
        status: 'completed',
        detail: 'Đã xác nhận có tài khoản Gmail đầu vào',
        updatedAt: nowIso,
      };
    }
    if (def.step === 2) {
      if (details.gmailPending === true || details.vaultEntryId === null) {
        return {
          ...def,
          status: 'pending',
          detail: 'Chờ xác nhận Gmail tạo xong rồi mới nạp Vault (write-only)',
          updatedAt: nowIso,
        };
      }
      return {
        ...def,
        status: 'completed',
        detail: `Đã ghi Vault (${details.vaultEntryId}, write-only)`,
        updatedAt: nowIso,
      };
    }
    if (def.step === 3) {
      return {
        ...def,
        status: 'completed',
        detail: `Đã gán route ${details.routeLabel}`,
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

/**
 * Atomic persistence store for Intake Wizard onboarding records (`storage/intake.json`),
 * backed by {@link JsonStore}.
 */
export class IntakeStore {
  private readonly store: JsonStore<IntakeStoreDocument>;
  private readonly clock: Clock;

  constructor(options: IntakeStoreOptions) {
    this.store = new JsonStore<IntakeStoreDocument>({
      filePath: options.filePath,
      defaultValue: createEmptyDocument,
      fsOps: options.fsOps,
      sleep: options.sleep,
      renameMaxAttempts: options.renameMaxAttempts,
      renameBaseDelayMs: options.renameBaseDelayMs,
    });
    this.clock = options.clock ?? (() => new Date());
  }

  /** Ensures `storage/intake.json` exists on disk. */
  async initialize(): Promise<void> {
    await this.store.read();
  }

  /** Atomically creates and persists a new {@link IntakeRecord}. */
  async create(input: CreateIntakeRecordInput): Promise<IntakeRecord> {
    return this.store.mutate((doc) => {
      if (doc.entries.length >= MAX_INTAKE_ENTRIES) {
        throw validationError(`Intake record limit of ${MAX_INTAKE_ENTRIES} entries reached`);
      }

      const existingIds = new Set(doc.entries.map((entry) => entry.id));
      const id = generateUniqueIntakeId(existingIds);
      const nowIso = this.clock().toISOString();

      const record: IntakeRecord = {
        id,
        email: input.email,
        vaultEntryId: input.vaultEntryId,
        hasPassword: input.hasPassword,
        route: input.route,
        routeRecommended: input.routeRecommended,
        routeWarning: input.routeWarning,
        slot: input.slot,
        proposedName: input.proposedName,
        confirmedName: input.confirmedName ?? null,
        stationLabel: input.stationLabel,
        status: input.status ?? 'in_progress',
        currentStep: input.currentStep ?? 4,
        steps: structuredClone(input.steps),
        createdDate: input.createdDate,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
        profileDirectory: input.profileDirectory ?? null,
        launcherPath: input.launcherPath ?? null,
        accountId: input.accountId ?? null,
        capability: input.capability ?? null,
        museNameStatus: input.museNameStatus ?? 'pending',
        lastError: input.lastError ?? null,
        gmail: input.gmail ?? null,
      };

      return {
        nextState: {
          version: 1,
          entries: [record, ...doc.entries],
        },
        result: structuredClone(record),
      };
    });
  }

  /** Looks up a persisted {@link IntakeRecord} by `id`, or returns `null` when absent. */
  async get(id: string): Promise<IntakeRecord | null> {
    const doc = await this.store.read();
    const found = doc.entries.find((entry) => entry.id === id);
    return found !== undefined ? structuredClone(found) : null;
  }

  /** Lists all persisted {@link IntakeRecord} entries (newest first). */
  async list(): Promise<IntakeRecord[]> {
    const doc = await this.store.read();
    return structuredClone(doc.entries);
  }

  /** Atomically updates a persisted {@link IntakeRecord} by `id`, returning `null` if absent. */
  async update(
    id: string,
    mutator: (current: IntakeRecord, nowIso: string) => IntakeRecord,
  ): Promise<IntakeRecord | null> {
    return this.store.mutate((doc) => {
      const targetIndex = doc.entries.findIndex((entry) => entry.id === id);
      if (targetIndex === -1) {
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }
      const existing = doc.entries[targetIndex];
      if (existing === undefined) {
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const nowIso = this.clock().toISOString();
      const updated = mutator(structuredClone(existing), nowIso);
      const nextEntries = doc.entries.slice();
      nextEntries[targetIndex] = {
        ...updated,
        id: existing.id,
        createdAt: existing.createdAt,
        createdDate: existing.createdDate,
        updatedAt: nowIso,
      };

      return {
        nextState: {
          version: 1,
          entries: nextEntries,
        },
        result: structuredClone(nextEntries[targetIndex]),
      };
    });
  }

  /** Atomically removes an {@link IntakeRecord} by `id`, returning the removed record or `null`. */
  async remove(id: string): Promise<IntakeRecord | null> {
    return this.store.mutate((doc) => {
      const targetIndex = doc.entries.findIndex((entry) => entry.id === id);
      if (targetIndex === -1) {
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }
      const removed = doc.entries[targetIndex];
      if (removed === undefined) {
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const nextEntries = doc.entries.filter((entry) => entry.id !== id);
      return {
        nextState: {
          version: 1,
          entries: nextEntries,
        },
        result: structuredClone(removed),
      };
    });
  }
}
