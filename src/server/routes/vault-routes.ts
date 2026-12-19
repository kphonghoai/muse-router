import { notFoundError, validationError } from '../../errors/station-error.ts';
import type { AccountPool } from '../../pool/account-pool.ts';
import type { MaskedAccountRecord } from '../../pool/types.ts';
import type {
  CreateVaultEntryInput,
  UpdateVaultEntryInput,
  VaultEntryRecord,
  VaultStore,
} from '../../storage/vault-store.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { RouteRegistrar } from './account-routes.ts';

const MAX_LABEL_LENGTH = 120;
const MAX_EMAIL_LENGTH = 254;
const MAX_PASSWORD_LENGTH = 1024;
const MAX_NOTE_LENGTH = 500;

/** Dependencies injected into {@link registerVaultRoutes}. */
export interface VaultRoutesDependencies {
  readonly vaultStore: VaultStore;
  readonly accountPool: AccountPool;
}

/** Minimal linked station account summary exposed on a public vault entry. */
export interface VaultLinkedAccount {
  readonly id: string;
  readonly label: string;
}

/** Public API projection of a vault entry; passwords are write-only and never serialized. */
export interface VaultEntryPublic {
  readonly id: string;
  readonly label: string;
  readonly email: string;
  readonly hasPassword: boolean;
  readonly accountId: string | null;
  readonly linkedAccount: VaultLinkedAccount | null;
  /**
   * True when the linked station account's keep-alive state is
   * session_expired, i.e. this vault entry's account needs a fresh
   * login/cookie. Marker only; the station does not auto-relogin.
   */
  readonly needsRelogin: boolean;
  readonly note: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** JSON response payload returned by single-entry vault endpoints. */
export interface VaultEntryResponse {
  readonly entry: VaultEntryPublic;
}

/** JSON response payload returned by `GET /admin/api/vault`. */
export interface VaultListResponse {
  readonly entries: VaultEntryPublic[];
  readonly total: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateLabel(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw validationError('Field "label" is required and must be a string', { param: 'label' });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw validationError('Field "label" must not be empty', { param: 'label' });
  }
  if (trimmed.length > MAX_LABEL_LENGTH) {
    throw validationError(`Field "label" must be at most ${MAX_LABEL_LENGTH} characters`, {
      param: 'label',
    });
  }
  return trimmed;
}

function validateEmail(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw validationError('Field "email" is required and must be a string', { param: 'email' });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw validationError('Field "email" must not be empty', { param: 'email' });
  }
  if (trimmed.length > MAX_EMAIL_LENGTH) {
    throw validationError(`Field "email" must be at most ${MAX_EMAIL_LENGTH} characters`, {
      param: 'email',
    });
  }
  if (!trimmed.includes('@')) {
    throw validationError('Field "email" must contain "@"', { param: 'email' });
  }
  return trimmed;
}

function validateNote(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw validationError('Field "note" must be a string', { param: 'note' });
  }
  if (raw.length > MAX_NOTE_LENGTH) {
    throw validationError(`Field "note" must be at most ${MAX_NOTE_LENGTH} characters`, {
      param: 'note',
    });
  }
  return raw;
}

function validateAccountId(raw: unknown): string | null {
  if (raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw validationError('Field "accountId" must be a string or null', { param: 'accountId' });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw validationError('Field "accountId" must be a non-empty string or null', {
      param: 'accountId',
    });
  }
  return trimmed;
}

function validateCreatePassword(raw: unknown): string | null {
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

function validatePatchPassword(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === '') {
    return undefined;
  }
  if (raw === null) {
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

function parseCreateBody(body: unknown): CreateVaultEntryInput {
  if (!isPlainRecord(body)) {
    throw validationError('Request body must be a JSON object');
  }

  const label = validateLabel(body['label']);
  const email = validateEmail(body['email']);
  const password = validateCreatePassword(body['password']);
  const note = body['note'] !== undefined ? validateNote(body['note']) : '';
  const accountId = body['accountId'] !== undefined ? validateAccountId(body['accountId']) : null;

  return {
    label,
    email,
    password,
    accountId,
    note,
  };
}

function parsePatchBody(body: unknown): UpdateVaultEntryInput {
  if (!isPlainRecord(body)) {
    throw validationError('Request body must be a JSON object');
  }

  const label = body['label'] !== undefined ? validateLabel(body['label']) : undefined;
  const email = body['email'] !== undefined ? validateEmail(body['email']) : undefined;
  const password =
    Object.prototype.hasOwnProperty.call(body, 'password')
      ? validatePatchPassword(body['password'])
      : undefined;
  const note = body['note'] !== undefined ? validateNote(body['note']) : undefined;
  const accountId =
    body['accountId'] !== undefined ? validateAccountId(body['accountId']) : undefined;

  return {
    ...(label !== undefined ? { label } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

function resolveLinkedAccount(
  entry: VaultEntryRecord,
  accounts: readonly MaskedAccountRecord[],
  accountsById: ReadonlyMap<string, MaskedAccountRecord>,
): MaskedAccountRecord | null {
  if (entry.accountId !== null) {
    const exactMatch = accountsById.get(entry.accountId);
    if (exactMatch !== undefined) {
      return exactMatch;
    }
  }

  const needle = entry.email.toLowerCase();
  if (needle.length > 0) {
    for (const account of accounts) {
      if (account.label.toLowerCase().includes(needle)) {
        return account;
      }
    }
  }

  return null;
}

function buildAccountsIndex(
  accounts: readonly MaskedAccountRecord[],
): ReadonlyMap<string, MaskedAccountRecord> {
  const index = new Map<string, MaskedAccountRecord>();
  for (const account of accounts) {
    index.set(account.id, account);
  }
  return index;
}

function toPublicEntry(
  record: VaultEntryRecord,
  accounts: readonly MaskedAccountRecord[],
  accountsById: ReadonlyMap<string, MaskedAccountRecord>,
): VaultEntryPublic {
  const linked = resolveLinkedAccount(record, accounts, accountsById);
  return {
    id: record.id,
    label: record.label,
    email: record.email,
    hasPassword: record.password !== null && record.password.length > 0,
    accountId: record.accountId,
    linkedAccount:
      linked === null ? null : { id: linked.id, label: linked.label },
    needsRelogin: linked !== null && linked.needsRelogin,
    note: record.note,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Registers the admin-only Account Vault CRUD endpoints:
 * - `POST /admin/api/vault`
 * - `GET /admin/api/vault`
 * - `GET /admin/api/vault/:id`
 * - `PATCH /admin/api/vault/:id`
 * - `DELETE /admin/api/vault/:id`
 */
export function registerVaultRoutes(
  registrar: RouteRegistrar,
  deps: VaultRoutesDependencies,
): void {
  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/vault',
    handler: async (ctx) => {
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: false,
      });
      const input = parseCreateBody(body);
      const created = await deps.vaultStore.create(input);
      const accounts = await deps.accountPool.listAccounts();
      const accountsById = buildAccountsIndex(accounts);
      const payload: VaultEntryResponse = {
        entry: toPublicEntry(created, accounts, accountsById),
      };
      sendJson(ctx.res, 201, payload);
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/vault',
    handler: async (ctx) => {
      const [records, accounts] = await Promise.all([
        deps.vaultStore.list(),
        deps.accountPool.listAccounts(),
      ]);
      const accountsById = buildAccountsIndex(accounts);
      const entries = records.map((record) => toPublicEntry(record, accounts, accountsById));
      const payload: VaultListResponse = {
        entries,
        total: entries.length,
      };
      sendJson(ctx.res, 200, payload);
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/vault/:id',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const [record, accounts] = await Promise.all([
        deps.vaultStore.get(id),
        deps.accountPool.listAccounts(),
      ]);
      if (record === null) {
        throw notFoundError(`Vault entry "${id}" not found`);
      }
      const accountsById = buildAccountsIndex(accounts);
      const payload: VaultEntryResponse = {
        entry: toPublicEntry(record, accounts, accountsById),
      };
      sendJson(ctx.res, 200, payload);
    },
  });

  registrar.registerRoute({
    method: 'PATCH',
    pattern: '/admin/api/vault/:id',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: false,
      });
      const patch = parsePatchBody(body);
      const updated = await deps.vaultStore.update(id, patch);
      if (updated === null) {
        throw notFoundError(`Vault entry "${id}" not found`);
      }
      const accounts = await deps.accountPool.listAccounts();
      const accountsById = buildAccountsIndex(accounts);
      const payload: VaultEntryResponse = {
        entry: toPublicEntry(updated, accounts, accountsById),
      };
      sendJson(ctx.res, 200, payload);
    },
  });

  registrar.registerRoute({
    method: 'DELETE',
    pattern: '/admin/api/vault/:id',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const removed = await deps.vaultStore.remove(id);
      if (removed === null) {
        throw notFoundError(`Vault entry "${id}" not found`);
      }
      const accounts = await deps.accountPool.listAccounts();
      const accountsById = buildAccountsIndex(accounts);
      const payload: VaultEntryResponse = {
        entry: toPublicEntry(removed, accounts, accountsById),
      };
      sendJson(ctx.res, 200, payload);
    },
  });
}
