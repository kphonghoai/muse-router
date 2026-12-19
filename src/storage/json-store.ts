import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/** Default maximum number of attempts when retrying Windows rename contention errors. */
export const DEFAULT_RENAME_MAX_ATTEMPTS = 5;

/** Default initial exponential backoff delay in milliseconds for rename retries. */
export const DEFAULT_RENAME_BASE_DELAY_MS = 25;

const RETRYABLE_RENAME_CODES = new Set<string>(['EPERM', 'EBUSY', 'EACCES']);

/** Minimal file handle abstraction used by {@link JsonStore} for fsync-before-rename writes. */
export interface JsonStoreFileHandle {
  writeFile(data: string, encoding: BufferEncoding): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** Injectable filesystem operations used by {@link JsonStore}. */
export interface JsonStoreFs {
  mkdir(dirPath: string, options: { recursive: true }): Promise<string | undefined>;
  readFile(targetPath: string, encoding: BufferEncoding): Promise<string>;
  open(targetPath: string, flags: string): Promise<JsonStoreFileHandle>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(targetPath: string, options: { force: true }): Promise<void>;
}

/** Result returned by a {@link JsonStore.mutate} callback. */
export interface JsonStoreMutationResult<T, R> {
  readonly nextState: T;
  readonly result: R;
  readonly write?: boolean;
}

/** Configuration options for constructing a {@link JsonStore}. */
export interface JsonStoreOptions<T> {
  readonly filePath: string;
  readonly defaultValue: () => T;
  readonly fsOps?: JsonStoreFs;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly renameMaxAttempts?: number;
  readonly renameBaseDelayMs?: number;
}

const DEFAULT_FS_OPS: JsonStoreFs = {
  mkdir: (dirPath, options) => fs.mkdir(dirPath, options),
  readFile: (targetPath, encoding) => fs.readFile(targetPath, encoding),
  open: (targetPath, flags) => fs.open(targetPath, flags),
  rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
  rm: (targetPath, options) => fs.rm(targetPath, options),
};

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string') {
      return code;
    }
  }
  return undefined;
}

const pathQueues = new Map<string, Promise<void>>();

function normalizeQueueKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function enqueueForPath<R>(filePath: string, operation: () => Promise<R>): Promise<R> {
  const key = normalizeQueueKey(filePath);
  const previous = pathQueues.get(key) ?? Promise.resolve();
  const next = previous.then(() => operation());
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  const cleanup = settled.finally(() => {
    if (pathQueues.get(key) === cleanup) {
      pathQueues.delete(key);
    }
  });
  pathQueues.set(key, cleanup);
  return next;
}

/**
 * Atomic JSON-file store with fsync-before-rename writes, bounded Windows rename retries,
 * and an in-process per-file serialized read/write queue.
 */
export class JsonStore<T> {
  readonly filePath: string;
  private readonly defaultValue: () => T;
  private readonly fsOps: JsonStoreFs;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly renameMaxAttempts: number;
  private readonly renameBaseDelayMs: number;

  constructor(options: JsonStoreOptions<T>) {
    this.filePath = path.resolve(options.filePath);
    this.defaultValue = options.defaultValue;
    this.fsOps = options.fsOps ?? DEFAULT_FS_OPS;
    this.sleep = options.sleep ?? defaultSleep;
    this.renameMaxAttempts = options.renameMaxAttempts ?? DEFAULT_RENAME_MAX_ATTEMPTS;
    this.renameBaseDelayMs = options.renameBaseDelayMs ?? DEFAULT_RENAME_BASE_DELAY_MS;
  }

  /**
   * Reads the persisted JSON document through the per-file serialized queue,
   * auto-creating missing directories and the initial file on first access.
   */
  read(): Promise<T> {
    return enqueueForPath(this.filePath, () => this.readUnsafe());
  }

  /**
   * Atomically persists a full JSON document through the per-file serialized queue.
   */
  write(data: T): Promise<T> {
    const snapshot = structuredClone(data);
    return enqueueForPath(this.filePath, async () => {
      await this.writeAtomicUnsafe(snapshot);
      return structuredClone(snapshot);
    });
  }

  /**
   * Atomically reads, transforms, and persists the JSON document in a single queued critical section.
   */
  update(mutator: (current: T) => Promise<T> | T): Promise<T> {
    return enqueueForPath(this.filePath, async () => {
      const current = await this.readUnsafe();
      const updated = await mutator(current);
      const snapshot = structuredClone(updated);
      await this.writeAtomicUnsafe(snapshot);
      return structuredClone(snapshot);
    });
  }

  /**
   * Runs a serialized read-modify-write transaction that returns an arbitrary result alongside
   * the next state, optionally skipping the disk write when `write: false`.
   */
  mutate<R>(
    mutator: (
      current: T,
    ) => Promise<JsonStoreMutationResult<T, R>> | JsonStoreMutationResult<T, R>,
  ): Promise<R> {
    return enqueueForPath(this.filePath, async () => {
      const current = await this.readUnsafe();
      const outcome = await mutator(current);
      if (outcome.write !== false) {
        const snapshot = structuredClone(outcome.nextState);
        await this.writeAtomicUnsafe(snapshot);
      }
      return outcome.result;
    });
  }

  private async readUnsafe(): Promise<T> {
    try {
      const rawText = await this.fsOps.readFile(this.filePath, 'utf8');
      return JSON.parse(rawText) as T;
    } catch (error: unknown) {
      if (getErrnoCode(error) === 'ENOENT') {
        const initial = structuredClone(this.defaultValue());
        await this.writeAtomicUnsafe(initial);
        return structuredClone(initial);
      }
      throw error;
    }
  }

  private async writeAtomicUnsafe(data: T): Promise<void> {
    const dir = path.dirname(this.filePath);
    await this.fsOps.mkdir(dir, { recursive: true });

    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    const randomToken = crypto.randomBytes(6).toString('hex');
    const tempPath = path.join(
      dir,
      `${path.basename(this.filePath)}.${process.pid}.${randomToken}.tmp`,
    );

    let tempCreated = false;
    try {
      const handle = await this.fsOps.open(tempPath, 'wx');
      tempCreated = true;
      try {
        await handle.writeFile(serialized, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }

      await this.renameWithRetry(tempPath, this.filePath);
      tempCreated = false;
    } finally {
      if (tempCreated) {
        await this.fsOps.rm(tempPath, { force: true }).catch(() => undefined);
      }
    }
  }

  private async renameWithRetry(sourcePath: string, targetPath: string): Promise<void> {
    let attempt = 1;
    while (true) {
      try {
        await this.fsOps.rename(sourcePath, targetPath);
        return;
      } catch (error: unknown) {
        const code = getErrnoCode(error);
        const isRetryable = code !== undefined && RETRYABLE_RENAME_CODES.has(code);
        if (!isRetryable || attempt >= this.renameMaxAttempts) {
          throw error;
        }
        const delayMs = this.renameBaseDelayMs * 2 ** (attempt - 1);
        await this.sleep(delayMs);
        attempt += 1;
      }
    }
  }
}
