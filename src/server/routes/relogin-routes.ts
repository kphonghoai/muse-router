import { notFoundError } from '../../errors/station-error.ts';
import type { ReloginService } from '../../relogin/relogin-service.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { RouteRegistrar } from './account-routes.ts';

/** Dependencies injected into {@link registerReloginRoutes}. */
export interface ReloginRoutesDependencies {
  readonly reloginService: ReloginService;
}

/**
 * Registers the admin-only Account Auto-Relogin queue, status, and watchdog endpoints:
 * - `POST /admin/api/accounts/:id/relogin`
 * - `GET /admin/api/accounts/:id/relogin`
 * - `GET /admin/api/relogin`
 * - `POST /admin/api/relogin/watchdog/scan`
 */
export function registerReloginRoutes(
  registrar: RouteRegistrar,
  deps: ReloginRoutesDependencies,
): void {
  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/accounts/:id/relogin',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: true,
      });

      const outcome = await deps.reloginService.enqueueRelogin(id, 'manual');
      if (outcome === null) {
        throw notFoundError(`Account "${id}" not found`);
      }

      sendJson(ctx.res, outcome.deduplicated ? 200 : 202, {
        ok: true,
        deduplicated: outcome.deduplicated,
        queuePosition: outcome.queuePosition,
        job: outcome.job,
      });
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/accounts/:id/relogin',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const status = await deps.reloginService.getAccountStatus(id);
      if (status === null) {
        throw notFoundError(`Account "${id}" not found`);
      }
      sendJson(ctx.res, 200, status);
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/relogin',
    handler: (ctx) => {
      sendJson(ctx.res, 200, deps.reloginService.getGlobalStatus());
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/relogin/watchdog/scan',
    handler: async (ctx) => {
      const enqueuedCount = await deps.reloginService.runWatchdogOnce();
      sendJson(ctx.res, 200, {
        ok: true,
        enqueuedCount,
        status: deps.reloginService.getGlobalStatus(),
      });
    },
  });
}
