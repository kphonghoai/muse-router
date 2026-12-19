import fs from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { forbiddenError, notFoundError } from '../../errors/station-error.ts';
import type { RouteRegistrar } from './account-routes.ts';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(CURRENT_DIR, '..', '..', '..');
const DEFAULT_PUBLIC_DIR = path.join(PACKAGE_ROOT, 'src', 'ui', 'public');
const DEFAULT_COMPILED_DIR = path.join(PACKAGE_ROOT, 'dist', 'public');

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

const RAW_TRAVERSAL_PATTERN = /(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e|%2f|%5c|%00|\\/i;

/** Options accepted by {@link registerUiRoutes}. */
export interface UiRoutesOptions {
  readonly publicDir?: string;
  readonly compiledDir?: string;
}

function getRawPathWithoutQuery(rawUrl: string | undefined): string {
  if (rawUrl === undefined) {
    return '/';
  }
  const queryIndex = rawUrl.indexOf('?');
  return queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
}

function isContainedPath(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const relativePath = path.relative(resolvedRoot, resolvedCandidate);
  return (
    relativePath.length > 0 &&
    relativePath !== '..' &&
    !relativePath.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativePath)
  );
}

function decodeRelativeAssetSegments(rawRelativePath: string): string[] {
  const rawSegments = rawRelativePath.split('/');
  const decoded: string[] = [];

  for (const segment of rawSegments) {
    if (segment.length === 0) {
      throw forbiddenError('Invalid static asset path');
    }

    let decodedSegment: string;
    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {
      throw forbiddenError('Malformed URI encoding in static asset path');
    }

    if (
      decodedSegment.length === 0 ||
      decodedSegment === '.' ||
      decodedSegment === '..' ||
      decodedSegment.includes('/') ||
      decodedSegment.includes('\\') ||
      decodedSegment.includes('\0')
    ) {
      throw forbiddenError('Path traversal is forbidden');
    }

    decoded.push(decodedSegment);
  }

  return decoded;
}

function getMimeTypeForFile(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? null;
}

async function resolveExistingFile(
  rootDir: string,
  segments: readonly string[],
): Promise<string | null> {
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, ...segments);
  if (!isContainedPath(resolvedRoot, candidate)) {
    throw forbiddenError('Path traversal is forbidden');
  }

  let stats;
  try {
    stats = await fs.stat(candidate);
  } catch {
    return null;
  }

  if (!stats.isFile()) {
    return null;
  }

  const [realRoot, realCandidate] = await Promise.all([
    fs.realpath(resolvedRoot),
    fs.realpath(candidate),
  ]);
  if (!isContainedPath(realRoot, realCandidate)) {
    throw forbiddenError('Path traversal is forbidden');
  }

  return realCandidate;
}

async function sendStaticFile(
  res: ServerResponse,
  filePath: string,
  mimeType: string,
): Promise<void> {
  const content = await fs.readFile(filePath);
  res.writeHead(200, {
    'Content-Type': mimeType,
    'Content-Length': content.byteLength,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(content);
}

/**
 * Registers local Admin Dashboard static HTML, CSS, and compiled browser ESM routes:
 * - `GET /` and `GET /index.html` (`src/ui/public/index.html`)
 * - `GET /styles.css` (`src/ui/public/styles.css`)
 * - `GET /assets/*` (compiled ESM bundles from `dist/public/`, falling back to `src/ui/public/`)
 */
export function registerUiRoutes(
  registrar: RouteRegistrar,
  options: UiRoutesOptions = {},
): void {
  const publicDir = path.resolve(options.publicDir ?? DEFAULT_PUBLIC_DIR);
  const compiledDir = path.resolve(options.compiledDir ?? DEFAULT_COMPILED_DIR);

  const serveShellHtml = async (res: ServerResponse): Promise<void> => {
    const filePath = await resolveExistingFile(publicDir, ['index.html']);
    if (filePath === null) {
      throw notFoundError('Admin Dashboard HTML shell not found');
    }
    await sendStaticFile(res, filePath, 'text/html; charset=utf-8');
  };

  registrar.registerRoute({
    method: 'GET',
    pattern: '/',
    handler: async (ctx) => {
      await serveShellHtml(ctx.res);
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/index.html',
    handler: async (ctx) => {
      await serveShellHtml(ctx.res);
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/styles.css',
    handler: async (ctx) => {
      const filePath = await resolveExistingFile(publicDir, ['styles.css']);
      if (filePath === null) {
        throw notFoundError('Admin Dashboard stylesheet not found');
      }
      await sendStaticFile(ctx.res, filePath, 'text/css; charset=utf-8');
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/favicon.ico',
    handler: (ctx) => {
      ctx.res.writeHead(204, {
        'Cache-Control': 'public, max-age=86400',
      });
      ctx.res.end();
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/assets/*',
    handler: async (ctx) => {
      const rawPath = getRawPathWithoutQuery(ctx.req.url);
      if (RAW_TRAVERSAL_PATTERN.test(rawPath)) {
        throw forbiddenError('Path traversal is forbidden');
      }

      const rawRelative = ctx.params['*'] ?? '';
      const segments = decodeRelativeAssetSegments(rawRelative);

      const candidateName = segments[segments.length - 1] ?? '';
      const mimeType = getMimeTypeForFile(candidateName);
      if (mimeType === null) {
        throw notFoundError(`Asset "${rawRelative}" not found`);
      }

      const compiledFile = await resolveExistingFile(compiledDir, segments);
      if (compiledFile !== null) {
        await sendStaticFile(ctx.res, compiledFile, mimeType);
        return;
      }

      const staticFile = await resolveExistingFile(publicDir, segments);
      if (staticFile !== null) {
        await sendStaticFile(ctx.res, staticFile, mimeType);
        return;
      }

      throw notFoundError(`Asset "${rawRelative}" not found`);
    },
  });
}
