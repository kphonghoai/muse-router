import { notFoundError, validationError } from '../../errors/station-error.ts';
import type {
  TestLogClassification,
  TestLogFilter,
  TestLogStore,
  TestLogType,
} from '../../storage/test-log-store.ts';
import type { AccountTestKind, AccountTester } from '../../upstream/account-tester.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { RouteRegistrar } from './account-routes.ts';

const VALID_TEST_TYPES = new Set<string>(['proxy', 'cookie', 'video']);
const VALID_CLASSIFICATIONS = new Set<string>([
  'ok',
  'failed',
  'region_blocked',
  'session_expired',
  'error',
]);
const MAX_TEST_LOG_LIMIT = 1000;
const STRICT_INTEGER_PATTERN = /^-?\d+$/;

/** Dependencies injected into {@link registerTestRoutes}. */
export interface TestRoutesDependencies {
  readonly accountTester: AccountTester;
  readonly testLogStore: TestLogStore;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAccountTestKind(raw: unknown): AccountTestKind {
  if (raw === 'cookie' || raw === 'video') {
    return raw;
  }
  throw validationError('Field "kind" is required and must be either "cookie" or "video"', {
    param: 'kind',
  });
}

function parseOptionalDurationSec(raw: unknown): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw validationError('Field "durationSec" must be a finite number', {
      param: 'durationSec',
    });
  }
  return raw;
}

function isTestLogType(value: string): value is TestLogType {
  return VALID_TEST_TYPES.has(value);
}

function isTestLogClassification(value: string): value is TestLogClassification {
  return VALID_CLASSIFICATIONS.has(value);
}

function parseTestLogQuery(searchParams: URLSearchParams): {
  readonly filter: Omit<TestLogFilter, 'limit'>;
  readonly limit: number | undefined;
} {
  let classification: TestLogClassification | undefined;
  if (searchParams.has('classification')) {
    const raw = (searchParams.get('classification') ?? '').trim();
    if (!isTestLogClassification(raw)) {
      throw validationError(
        'Query parameter "classification" must be one of: ok, failed, region_blocked, session_expired, error',
        { param: 'classification' },
      );
    }
    classification = raw;
  }

  let testType: TestLogType | undefined;
  if (searchParams.has('testType')) {
    const raw = (searchParams.get('testType') ?? '').trim();
    if (!isTestLogType(raw)) {
      throw validationError('Query parameter "testType" must be one of: proxy, cookie, video', {
        param: 'testType',
      });
    }
    testType = raw;
  }

  let accountId: string | undefined;
  if (searchParams.has('accountId')) {
    const raw = (searchParams.get('accountId') ?? '').trim();
    if (raw.length === 0) {
      throw validationError('Query parameter "accountId" must be a non-empty string', {
        param: 'accountId',
      });
    }
    accountId = raw;
  }

  let proxyId: string | undefined;
  if (searchParams.has('proxyId')) {
    const raw = (searchParams.get('proxyId') ?? '').trim();
    if (raw.length === 0) {
      throw validationError('Query parameter "proxyId" must be a non-empty string', {
        param: 'proxyId',
      });
    }
    proxyId = raw;
  }

  let limit: number | undefined;
  if (searchParams.has('limit')) {
    const raw = (searchParams.get('limit') ?? '').trim();
    if (!STRICT_INTEGER_PATTERN.test(raw)) {
      throw validationError(
        `Query parameter "limit" must be an integer between 1 and ${MAX_TEST_LOG_LIMIT}`,
        { param: 'limit' },
      );
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_TEST_LOG_LIMIT) {
      throw validationError(
        `Query parameter "limit" must be an integer between 1 and ${MAX_TEST_LOG_LIMIT}`,
        { param: 'limit' },
      );
    }
    limit = parsed;
  }

  return {
    filter: {
      ...(classification !== undefined ? { classification } : {}),
      ...(testType !== undefined ? { testType } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(proxyId !== undefined ? { proxyId } : {}),
    },
    limit,
  };
}

/**
 * Registers the admin-only account diagnostic test trigger and test-log query endpoints:
 * - `POST /admin/api/accounts/:id/test`
 * - `GET /admin/api/test-logs`
 */
export function registerTestRoutes(
  registrar: RouteRegistrar,
  deps: TestRoutesDependencies,
): void {
  registrar.registerRoute({
    method: 'POST',
    pattern: '/admin/api/accounts/:id/test',
    handler: async (ctx) => {
      const id = ctx.params['id'] ?? '';
      const body = await readJsonBody(ctx.req, {
        maxBytes: ctx.config.maxBodyBytes,
        allowEmpty: false,
      });

      if (!isPlainRecord(body)) {
        throw validationError('Request body must be a JSON object');
      }

      const kind = parseAccountTestKind(body['kind']);
      const durationSec = parseOptionalDurationSec(body['durationSec']);

      const result = await deps.accountTester.runTest(id, {
        kind,
        ...(durationSec !== undefined ? { durationSec } : {}),
      });
      if (result === null) {
        throw notFoundError(`Account "${id}" not found`);
      }

      sendJson(ctx.res, 200, {
        account: result.account,
        testLog: result.testLog,
        autoDisabled: result.autoDisabled,
      });
    },
  });

  registrar.registerRoute({
    method: 'GET',
    pattern: '/admin/api/test-logs',
    handler: async (ctx) => {
      const { filter, limit } = parseTestLogQuery(ctx.url.searchParams);
      const matchingEntries = await deps.testLogStore.list(filter);
      const entries = limit !== undefined ? matchingEntries.slice(0, limit) : matchingEntries;
      sendJson(ctx.res, 200, {
        entries,
        total: matchingEntries.length,
      });
    },
  });
}
