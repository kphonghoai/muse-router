import { notFoundError, validationError } from '../../errors/station-error.ts';
import type { ProxyRegistry } from '../../proxy/proxy-registry.ts';
import type { ProxyTester } from '../../proxy/proxy-tester.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { RouteRegistrar } from './account-routes.ts';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Registers the admin-only HTTP Proxy CRUD, bulk-import, and connectivity-test endpoints:
 * - `GET /admin/api/proxies`
 * - `POST /admin/api/proxies`
 * - `POST /admin/api/proxies/bulk`
 * - `POST /admin/api/proxies/test-all`
 * - `POST /admin/api/proxies/:id/test`
 * - `DELETE /admin/api/proxies/:id`
 */
export function registerProxyRoutes(
  registrar: RouteRegistrar,
  proxyRegistry: ProxyRegistry,
  proxyTester: ProxyTester,
): void {
  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/proxies',
    handler: async (ctx) => {
      const proxies = await proxyRegistry.listProxies();
      sendJson(ctx.res, 200, { proxies });
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/proxies',
    handler: async (ctx) => {
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: false,
      });

      const proxy = await proxyRegistry.createProxy(body);
      sendJson(ctx.res, 201, { proxy });
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/proxies/bulk',
    handler: async (ctx) => {
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBulkBodyBytes,
        allowEmpty: false,
      });

      if (!isPlainRecord(body)) {
        throw validationError('Request body must be a JSON object');
      }

      const rawText = 'text' in body && body['text'] !== undefined ? body['text'] : body['raw'];
      if (typeof rawText !== 'string') {
        throw validationError('Field "text" is required and must be a string', {
          param: 'text',
        });
      }

      const summary = await proxyRegistry.importBulk(rawText);
      const statusCode = summary.importedCount > 0 ? 201 : 200;
      sendJson(ctx.res, statusCode, summary);
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/proxies/test-all',
    handler: async (ctx) => {
      const outcome = await proxyTester.testAllProxies();
      sendJson(ctx.res, 200, outcome);
    },
  });

  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/proxies/:id/test',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const outcome = await proxyTester.testProxy(id);
      if (outcome === null) {
        throw notFoundError(`Proxy "${id}" not found`);
      }
      sendJson(ctx.res, 200, outcome);
    },
  });

  registrar.registerRoute({
    method: 'DELETE',
    pattern: '/admin/api/proxies/:id',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const result = await proxyRegistry.deleteProxy(id);
      if (result === null) {
        throw notFoundError(`Proxy "${id}" not found`);
      }
      sendJson(ctx.res, 200, result);
    },
  });
}
