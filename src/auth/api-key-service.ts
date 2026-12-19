import crypto from 'node:crypto';

import { JsonStore } from '../storage/json-store.ts';

/** Canonical prefix for all Muse Station API keys. */
export const API_KEY_PREFIX = 'm2a_';

const PUBLIC_ID_BYTES = 8;
const SECRET_BYTES = 24;
const SALT_BYTES = 16;
const SCRYPT_KEY_LENGTH = 64;

const PUBLIC_ID_PATTERN = /^[A-Za-z0-9-]+$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Parsed structural parts of a `m2a_<publicId>_<secret>` API key token. */
export interface ParsedApiKeyToken {
  readonly publicId: string;
  readonly secret: string;
}

/** Non-secret API key metadata safe for admin listings and request context. */
export interface ApiKeyPublicRecord {
  readonly id: string;
  readonly label: string;
  readonly prefix: string;
  readonly last4: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

/** Internal persisted record stored in `storage/keys.json`. */
export interface StoredApiKeyRecord extends ApiKeyPublicRecord {
  readonly keyHash: string;
  readonly salt: string;
}

/** Persisted schema for `storage/keys.json`. */
export interface KeysStoreDocument {
  readonly version: 1;
  readonly keys: StoredApiKeyRecord[];
}

/** Options accepted by {@link ApiKeyService.createKey}. */
export interface CreateApiKeyOptions {
  readonly label?: string;
}

/** Result returned once when creating a new API key. */
export interface CreateApiKeyResult {
  readonly key: string;
  readonly record: ApiKeyPublicRecord;
}

/** Function signature for synchronous scrypt derivation (injectable for deterministic testing). */
export type ScryptDeriveFn = (secret: string, salt: string, keyLength: number) => Buffer;

/** Options accepted by {@link ApiKeyService}. */
export interface ApiKeyServiceOptions {
  readonly filePath: string;
  readonly clock?: () => Date;
  readonly scryptFn?: ScryptDeriveFn;
}

function createEmptyKeysDocument(): KeysStoreDocument {
  return {
    version: 1,
    keys: [],
  };
}

function toPublicRecord(record: StoredApiKeyRecord): ApiKeyPublicRecord {
  return {
    id: record.id,
    label: record.label,
    prefix: record.prefix,
    last4: record.last4,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    revokedAt: record.revokedAt,
  };
}

function defaultScryptDerive(secret: string, salt: string, keyLength: number): Buffer {
  return crypto.scryptSync(secret, salt, keyLength);
}

/**
 * Parses a raw `m2a_<publicId>_<secret>` API key string into its lookup ID and secret.
 * Returns `null` when the token does not match the required structure.
 */
export function parseApiKeyToken(rawKey: string): ParsedApiKeyToken | null {
  if (!rawKey.startsWith(API_KEY_PREFIX)) {
    return null;
  }
  const remainder = rawKey.slice(API_KEY_PREFIX.length);
  const separatorIndex = remainder.indexOf('_');
  if (separatorIndex <= 0 || separatorIndex >= remainder.length - 1) {
    return null;
  }

  const publicId = remainder.slice(0, separatorIndex);
  const secret = remainder.slice(separatorIndex + 1);
  if (!PUBLIC_ID_PATTERN.test(publicId) || !SECRET_PATTERN.test(secret)) {
    return null;
  }

  return { publicId, secret };
}

/**
 * Manages `m2a_` API keys backed by an atomic JSON store (`storage/keys.json`)
 * with salted `scrypt` hashing, O(1) lookup by `publicId`, and immediate revocation.
 */
export class ApiKeyService {
  private readonly store: JsonStore<KeysStoreDocument>;
  private readonly clock: () => Date;
  private readonly scryptFn: ScryptDeriveFn;
  private readonly keyIndex = new Map<string, StoredApiKeyRecord>();
  private initialized = false;

  constructor(options: ApiKeyServiceOptions) {
    this.store = new JsonStore<KeysStoreDocument>({
      filePath: options.filePath,
      defaultValue: createEmptyKeysDocument,
    });
    this.clock = options.clock ?? (() => new Date());
    this.scryptFn = options.scryptFn ?? defaultScryptDerive;
  }

  /**
   * Generates a new `m2a_<publicId>_<secret>` key, persists only its salted scrypt hash
   * and non-secret metadata, and returns the plaintext key exactly once.
   */
  async createKey(options: CreateApiKeyOptions = {}): Promise<CreateApiKeyResult> {
    const label = (options.label ?? '').trim();

    return this.store.mutate((doc) => {
      const existingIds = new Set(doc.keys.map((entry) => entry.id));
      let publicId = crypto.randomBytes(PUBLIC_ID_BYTES).toString('hex');
      while (existingIds.has(publicId)) {
        publicId = crypto.randomBytes(PUBLIC_ID_BYTES).toString('hex');
      }

      const secret = crypto.randomBytes(SECRET_BYTES).toString('base64url');
      const plaintextKey = `${API_KEY_PREFIX}${publicId}_${secret}`;
      const salt = crypto.randomBytes(SALT_BYTES).toString('hex');
      const keyHash = this.scryptFn(secret, salt, SCRYPT_KEY_LENGTH).toString('hex');

      const storedRecord: StoredApiKeyRecord = {
        id: publicId,
        label,
        prefix: `${API_KEY_PREFIX}${publicId}`,
        last4: plaintextKey.slice(-4),
        keyHash,
        salt,
        createdAt: this.clock().toISOString(),
        lastUsedAt: null,
        revokedAt: null,
      };

      const nextDoc: KeysStoreDocument = {
        version: 1,
        keys: [...doc.keys, storedRecord],
      };
      this.syncIndex(nextDoc);

      return {
        nextState: nextDoc,
        result: {
          key: plaintextKey,
          record: toPublicRecord(storedRecord),
        },
      };
    });
  }

  /** Lists all API keys with non-secret metadata only (never hashes, salts, or raw secrets). */
  async listKeys(): Promise<ApiKeyPublicRecord[]> {
    await this.ensureInitialized();
    return Array.from(this.keyIndex.values(), toPublicRecord);
  }

  /** Returns non-secret metadata for a single API key by ID, or `null` when not found. */
  async getKey(id: string): Promise<ApiKeyPublicRecord | null> {
    await this.ensureInitialized();
    const record = this.keyIndex.get(id);
    return record === undefined ? null : toPublicRecord(record);
  }

  /**
   * Revokes an API key by ID, persisting `revokedAt` and immediately invalidating future checks.
   * Returns `null` when the key ID does not exist.
   */
  async revokeKey(id: string): Promise<ApiKeyPublicRecord | null> {
    return this.store.mutate((doc) => {
      const index = doc.keys.findIndex((entry) => entry.id === id);
      if (index === -1) {
        this.syncIndex(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const target = doc.keys[index];
      if (target === undefined) {
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      if (target.revokedAt !== null) {
        this.syncIndex(doc);
        return {
          nextState: doc,
          result: toPublicRecord(target),
          write: false,
        };
      }

      const updatedRecord: StoredApiKeyRecord = {
        ...target,
        revokedAt: this.clock().toISOString(),
      };
      const nextKeys = doc.keys.slice();
      nextKeys[index] = updatedRecord;
      const nextDoc: KeysStoreDocument = {
        version: 1,
        keys: nextKeys,
      };
      this.syncIndex(nextDoc);

      return {
        nextState: nextDoc,
        result: toPublicRecord(updatedRecord),
      };
    });
  }

  /**
   * Verifies a candidate `m2a_<publicId>_<secret>` API key using O(1) lookup by `publicId`
   * and at most one constant-time salted `scrypt` verification. Updates `lastUsedAt` on success.
   */
  async verifyKey(rawKey: string): Promise<ApiKeyPublicRecord | null> {
    const parsed = parseApiKeyToken(rawKey);
    if (parsed === null) {
      return null;
    }

    await this.ensureInitialized();
    const candidate = this.keyIndex.get(parsed.publicId);
    if (candidate === undefined || candidate.revokedAt !== null) {
      return null;
    }

    const storedHash = Buffer.from(candidate.keyHash, 'hex');
    const derivedHash = this.scryptFn(parsed.secret, candidate.salt, storedHash.byteLength);
    if (
      derivedHash.byteLength !== storedHash.byteLength ||
      !crypto.timingSafeEqual(derivedHash, storedHash)
    ) {
      return null;
    }

    return this.store.mutate((doc) => {
      const index = doc.keys.findIndex((entry) => entry.id === candidate.id);
      if (index === -1) {
        this.syncIndex(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const latest = doc.keys[index];
      if (latest === undefined || latest.revokedAt !== null) {
        this.syncIndex(doc);
        return {
          nextState: doc,
          result: null,
          write: false,
        };
      }

      const updatedRecord: StoredApiKeyRecord = {
        ...latest,
        lastUsedAt: this.clock().toISOString(),
      };
      const nextKeys = doc.keys.slice();
      nextKeys[index] = updatedRecord;
      const nextDoc: KeysStoreDocument = {
        version: 1,
        keys: nextKeys,
      };
      this.syncIndex(nextDoc);

      return {
        nextState: nextDoc,
        result: toPublicRecord(updatedRecord),
      };
    });
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    const doc = await this.store.read();
    this.syncIndex(doc);
  }

  private syncIndex(doc: KeysStoreDocument): void {
    this.keyIndex.clear();
    for (const entry of doc.keys) {
      this.keyIndex.set(entry.id, entry);
    }
    this.initialized = true;
  }
}
