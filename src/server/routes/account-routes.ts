import type { CdpStatus, CdpStatusProvider } from '../../cdp/cdp-status-provider.ts';
import { notFoundError, validationError } from '../../errors/station-error.ts';
import type { ImportErrorRow, StationLogger } from '../../logger.ts';
import type { AccountPool } from '../../pool/account-pool.ts';
import type { NanoBananaProvider, NanoBananaStatus } from '../../upstream/nano-banana-client.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { RouteDefinition } from '../station-server.ts';

/** Minimal route registrar interface satisfied by {@link StationServer}. */
export interface RouteRegistrar {
  registerRoute(route: RouteDefinition): void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatImportFailureDetails(errors: readonly ImportErrorRow[]): string {
  if (errors.length === 0) {
    return 'No valid accounts could be imported';
  }
  const preview = errors
    .slice(0, 5)
    .map((row) => `line ${row.line}: ${row.reason}`)
    .join('; ');
  return `No valid accounts imported (${preview})`;
}

async function resolveDashboardCdpStatus(
  cdpStatusProvider: CdpStatusProvider | undefined,
  logger: StationLogger,
): Promise<CdpStatus> {
  if (cdpStatusProvider === undefined) {
    return { status: 'unavailable' };
  }
  try {
    return await cdpStatusProvider.getStatus();
  } catch (error: unknown) {
    logger.warn('CDP status probe failed unexpectedly; returning degraded stopped status', {
      error,
    });
    return { status: 'stopped' };
  }
}

async function resolveDashboardNanoBananaStatus(
  nanoBananaProvider: NanoBananaProvider | undefined,
  logger: StationLogger,
): Promise<NanoBananaStatus | undefined> {
  if (nanoBananaProvider === undefined) {
    return undefined;
  }
  try {
    return await nanoBananaProvider.getStatus();
  } catch (error: unknown) {
    logger.warn('Nano Banana bridge status probe failed unexpectedly', {
      error,
    });
    return {
      available: false,
      reachable: false,
      cookieConfigured: false,
      clientReady: false,
      generationsToday: null,
      dailyCap: null,
      remainingToday: null,
      provider: null,
      backend: null,
      firefoxRunning: null,
      lastGenerationSuccessAt: null,
      lastGenerationFailureAt: null,
      unavailableReason: 'bridge_unreachable',
    };
  }
}

/**
 * Registers all canonical admin-only Account Pool & Dashboard HTTP endpoints:
 * - `GET /admin/api/dashboard`
 * - `GET /admin/api/nano-banana`
 * - `POST /admin/api/accounts/import/fields`
 * - `POST /admin/api/accounts/import/cookie-string`
 * - `POST /admin/api/accounts/import/pool`
 * - `POST /admin/api/accounts/export`
 * - `GET /admin/api/accounts`
 * - `GET /admin/api/accounts/:id`
 * - `PATCH /admin/api/accounts/:id`
 * - `POST /admin/api/accounts/:id/enable`
 * - `POST /admin/api/accounts/:id/disable`
 * - `DELETE /admin/api/accounts/:id`
 */
export function registerAccountRoutes(
  registrar: RouteRegistrar,
  accountPool: AccountPool,
  cdpStatusProvider?: CdpStatusProvider,
  nanoBananaProvider?: NanoBananaProvider,
): void {
  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/dashboard',
    handler: async (ctx) => {
      const [pool, cdp, nanoBanana] = await Promise.all([
        accountPool.getDashboardSummary(),
        resolveDashboardCdpStatus(cdpStatusProvider, ctx.logger),
        resolveDashboardNanoBananaStatus(nanoBananaProvider, ctx.logger),
      ]);
      sendJson(ctx.res, 200, {
        pool,
        cdp,
        ...(nanoBanana !== undefined ? { nanoBanana } : {}),
      });
    },
  });

  if (nanoBananaProvider !== undefined) {
    registrar.registerRoute({
      method: 'GET',
      pattern: '/admin/api/nano-banana',
      handler: async (ctx) => {
        const status = await resolveDashboardNanoBananaStatus(nanoBananaProvider, ctx.logger);
        sendJson(ctx.res, 200, status);
      },
    });
  }

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/accounts/import/fields',
    handler: async (ctx) => {
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: false,
      });

      const account = await accountPool.importFromFields(body);
      sendJson(ctx.res, 201, { account });
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/accounts/import/cookie-string',
    handler: async (ctx) => {
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBulkBodyBytes,
        allowEmpty: false,
      });

      if (!isPlainRecord(body)) {
        throw validationError('Request body must be a JSON object');
      }

      const rawCookieString = body['cookieString'] ?? body['raw'] ?? body['text'];
      if (typeof rawCookieString !== 'string') {
        throw validationError('Field "cookieString" is required and must be a string', {
          param: 'cookieString',
        });
      }

      const rawLabel = body['label'];
      if (rawLabel !== undefined && rawLabel !== null && typeof rawLabel !== 'string') {
        throw validationError('Field "label" must be a string', { param: 'label' });
      }

      const rawProxyId = body['proxyId'];
      if (rawProxyId !== undefined && rawProxyId !== null && typeof rawProxyId !== 'string') {
        throw validationError('Field "proxyId" must be a string', { param: 'proxyId' });
      }

      const summary = await accountPool.importFromCookieString(rawCookieString, {
        label: rawLabel ?? undefined,
        proxyId: rawProxyId ?? undefined,
      });

      if (summary.importedCount === 0) {
        throw validationError(formatImportFailureDetails(summary.errors), {
          param: 'cookieString',
        });
      }

      sendJson(ctx.res, 201, summary);
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/accounts/import/pool',
    handler: async (ctx) => {
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBulkBodyBytes,
        allowEmpty: false,
      });

      const summary = await accountPool.importPool(body);
      if (summary.importedCount === 0) {
        throw validationError(formatImportFailureDetails(summary.errors), {
          param: 'accounts',
        });
      }
      sendJson(ctx.res, 201, summary);
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/accounts/export',
    handler: async (ctx) => {
      const payload = await accountPool.exportPool();
      sendJson(ctx.res, 200, payload);
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/accounts',
    handler: async (ctx) => {
      const [accounts, poolMeta] = await Promise.all([
        accountPool.listAccounts(),
        accountPool.getPoolMeta(),
      ]);
      sendJson(ctx.res, 200, { accounts, poolMeta });
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/accounts/:id',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const account = await accountPool.getAccount(id);
      if (account === null) {
        throw notFoundError(`Account "${id}" not found`);
      }
      sendJson(ctx.res, 200, { account });
    },
  });

  registrar.registerRoute({
    method: 'PATCH',
    pattern: '/admin/api/accounts/:id',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: false,
      });

      const updated = await accountPool.updateAccount(id, body);
      if (updated === null) {
        throw notFoundError(`Account "${id}" not found`);
      }
      sendJson(ctx.res, 200, { account: updated });
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/accounts/:id/enable',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const account = await accountPool.enableAccount(id);
      if (account === null) {
        throw notFoundError(`Account "${id}" not found`);
      }
      sendJson(ctx.res, 200, { account });
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/accounts/:id/disable',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: true,
      });

      let reason: string | null | undefined;
      if (body !== undefined) {
        if (!isPlainRecord(body)) {
          throw validationError('Request body must be a JSON object');
        }
        const rawReason = body['reason'];
        if (rawReason !== undefined && rawReason !== null && typeof rawReason !== 'string') {
          throw validationError('Field "reason" must be a string', { param: 'reason' });
        }
        reason = rawReason;
      }

      const account = await accountPool.disableAccount(id, reason);
      if (account === null) {
        throw notFoundError(`Account "${id}" not found`);
      }
      sendJson(ctx.res, 200, { account });
    },
  });

  registrar.registerRoute({
    method: 'DELETE',
    pattern: '/admin/api/accounts/:id',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const deleted = await accountPool.deleteAccount(id);
      if (!deleted) {
        throw notFoundError(`Account "${id}" not found`);
      }
      sendJson(ctx.res, 200, { deleted: true, id });
    },
  });
}
