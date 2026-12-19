import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const SAFE_MEDIA_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'image/webp': '.webp',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
};

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
};

/** Metadata returned when binary media is persisted into {@link MediaStore}. */
export interface StoredMediaFile {
  readonly filename: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly filePath: string;
}

/** Loaded media asset returned by {@link MediaStore.read}. */
export interface LoadedMediaFile {
  readonly filename: string;
  readonly mimeType: string;
  readonly data: Buffer;
}

/** Construction options accepted by {@link MediaStore}. */
export interface MediaStoreOptions {
  readonly mediaDir: string;
}

function resolveExtension(mimeType: string): string {
  const normalized = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return MIME_TO_EXT[normalized] ?? '.bin';
}

function resolveMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}

/**
 * Local disk media store under `storage/media/` for downloaded `/fs/read` image and video outputs.
 * Serves files back safely with strict filename validation and path-traversal containment.
 */
export class MediaStore {
  readonly mediaDir: string;

  constructor(options: MediaStoreOptions) {
    this.mediaDir = path.resolve(options.mediaDir);
  }

  /** Atomically writes binary media bytes and returns a safe downloadable filename. */
  async save(
    prefix: string,
    data: Buffer,
    mimeType: string,
  ): Promise<StoredMediaFile> {
    await fs.mkdir(this.mediaDir, { recursive: true });
    const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'media';
    const id = crypto.randomBytes(8).toString('hex');
    const ext = resolveExtension(mimeType);
    const filename = `${cleanPrefix}_${id}${ext}`;
    const targetPath = path.join(this.mediaDir, filename);
    const tempPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;

    await fs.writeFile(tempPath, data);
    try {
      await fs.rename(tempPath, targetPath);
    } catch (error: unknown) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }

    return {
      filename,
      mimeType: resolveMimeType(filename),
      byteLength: data.length,
      filePath: targetPath,
    };
  }

  /** Extracts a safe stored media filename from a `/v1/media/<filename>` URL or path, or returns `null`. */
  resolveFilenameFromUrl(mediaUrl: string): string | null {
    const trimmed = mediaUrl.trim();
    if (trimmed.length === 0) {
      return null;
    }
    let pathname = trimmed;
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      try {
        pathname = new URL(trimmed).pathname;
      } catch {
        return null;
      }
    }
    const marker = '/v1/media/';
    const markerIdx = pathname.indexOf(marker);
    if (markerIdx === -1) {
      return null;
    }
    const rawSegment = pathname.slice(markerIdx + marker.length).split('?')[0] ?? '';
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }
    if (!SAFE_MEDIA_FILENAME_RE.test(decoded) || decoded.includes('..')) {
      return null;
    }
    return decoded;
  }

  /** Returns the byte length on disk for a stored media filename, or `null` if absent/invalid. */
  async statFileBytes(filename: string): Promise<number | null> {
    if (!SAFE_MEDIA_FILENAME_RE.test(filename) || filename.includes('..')) {
      return null;
    }
    const candidate = path.resolve(this.mediaDir, filename);
    const relative = path.relative(this.mediaDir, candidate);
    if (
      relative.length === 0 ||
      relative.startsWith('..') ||
      path.isAbsolute(relative)
    ) {
      return null;
    }

    try {
      const stats = await fs.stat(candidate);
      return stats.isFile() ? stats.size : null;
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
  }

  /** Reads a previously stored media file by safe filename, or returns `null` when absent/invalid. */
  async read(filename: string): Promise<LoadedMediaFile | null> {
    if (!SAFE_MEDIA_FILENAME_RE.test(filename) || filename.includes('..')) {
      return null;
    }
    const candidate = path.resolve(this.mediaDir, filename);
    const relative = path.relative(this.mediaDir, candidate);
    if (
      relative.length === 0 ||
      relative.startsWith('..') ||
      path.isAbsolute(relative)
    ) {
      return null;
    }

    try {
      const data = await fs.readFile(candidate);
      return {
        filename,
        mimeType: resolveMimeType(filename),
        data,
      };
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
  }
}
