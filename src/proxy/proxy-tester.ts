import { performance } from 'node:perf_hooks';

import {
  DEFAULT_PROBE_URL,
  DEFAULT_PROXY_TEST_CONCURRENCY,
  DEFAULT_PROXY_TEST_TIMEOUT_MS,
} from '../config.ts';
import { REDACTED_VALUE, SecretRedactor, type StationLogger } from '../logger.ts';
import type { TestLogClassification, TestLogEntry, TestLogStore } from '../storage/test-log-store.ts';
import type { ProxyClock, ProxyRegistry } from './proxy-registry.ts';
import { ProxyTransport, ProxyTransportError } from './proxy-transport.ts';
import { maskProxy } from './proxy-validator.ts';
import type { MaskedProxyRecord, ProxyRecord, ProxyTestResult } from './types.ts';

const MAX_PROBE_BODY_BYTES = 1024 * 1024;

/** Request payload passed to an injectable {@link ProbeTransport}. */
export interface ProbeTransportRequest {
  readonly proxy: ProxyRecord;
  readonly url: string;
  readonly timeoutMs: number;
}

/** Raw HTTP response returned by a {@link ProbeTransport}. */
export interface ProbeTransportResponse {
  readonly statusCode: number;
  readonly body: string;
}

/** Injectable probe transport abstraction (backed by {@link ProxyTransport} by default). */
export interface ProbeTransport {
  executeProbe(request: ProbeTransportRequest): Promise<ProbeTransportResponse>;
}

/** Validated canonical GeoIP probe payload. */
export interface ParsedProbePayload {
  readonly ip: string;
  readonly countryCode: string;
  readonly countryName: string;
}

/** Outcome returned for a single proxy connectivity test. */
export interface SingleProxyTestOutcome {
  readonly proxy: MaskedProxyRecord;
  readonly result: ProxyTestResult;
  readonly testLog: TestLogEntry;
}

/** Aggregate pass/fail counts returned by {@link ProxyTester.testAllProxies}. */
export interface TestAllProxiesSummary {
  readonly total: number;
  readonly ok: number;
  readonly failed: number;
}

/** Batch outcome returned by {@link ProxyTester.testAllProxies}. */
export interface TestAllProxiesOutcome {
  readonly results: SingleProxyTestOutcome[];
  readonly summary: TestAllProxiesSummary;
}

/** Construction options accepted by {@link ProxyTester}. */
export interface ProxyTesterOptions {
  readonly proxyRegistry: ProxyRegistry;
  readonly testLogStore: TestLogStore;
  readonly logger?: StationLogger;
  readonly redactor?: SecretRedactor;
  readonly transport?: ProbeTransport;
  readonly probeUrl?: string;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  readonly clock?: ProxyClock;
  readonly nowMs?: () => number;
}

/** Error thrown when a single proxy connectivity test exceeds its timeout ceiling. */
export class ProxyProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Proxy test timed out after ${timeoutMs}ms`);
    this.name = 'ProxyProbeTimeoutError';
  }
}

/** Error thrown when a probe endpoint returns malformed JSON or missing required fields. */
export class ProxyProbePayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyProbePayloadError';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickNonEmptyString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubMessageForProxy(
  rawMessage: string,
  proxy: ProxyRecord,
  redactor: SecretRedactor,
): string {
  let scrubbed = redactor.redactString(rawMessage);
  if (proxy.password !== null && proxy.password.length > 0) {
    const secrets = new Set<string>([proxy.password]);
    const encoded = encodeURIComponent(proxy.password);
    if (encoded.length > 0) {
      secrets.add(encoded);
    }
    const basicToken = Buffer.from(
      `${proxy.username ?? ''}:${proxy.password}`,
      'utf8',
    ).toString('base64');
    if (basicToken.length > 0) {
      secrets.add(basicToken);
    }
    const sorted = Array.from(secrets).sort((left, right) => right.length - left.length);
    for (const secret of sorted) {
      scrubbed = scrubbed.replace(new RegExp(escapeRegExp(secret), 'g'), REDACTED_VALUE);
    }
  }
  return scrubbed;
}

/**
 * Parses and validates a probe JSON body against the normative `{ ip, countryCode, countryName }`
 * contract (with fallback aliases `query`, `country_code`, `country_name`, and `country`).
 */
export function parseProbeResponse(rawBody: string): ParsedProbePayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new ProxyProbePayloadError('Probe returned malformed JSON');
  }

  if (!isPlainRecord(parsed)) {
    throw new ProxyProbePayloadError('Probe returned malformed JSON object');
  }

  const ip = pickNonEmptyString(parsed, ['ip', 'query']);
  const countryCode = pickNonEmptyString(parsed, ['countryCode', 'country_code']);
  const countryName = pickNonEmptyString(parsed, ['countryName', 'country_name', 'country']);

  if (ip === null || countryCode === null || countryName === null) {
    throw new ProxyProbePayloadError(
      'Probe response missing required fields (ip, countryCode, countryName)',
    );
  }

  return {
    ip,
    countryCode: countryCode.toUpperCase(),
    countryName,
  };
}

/**
 * Formats a successful proxy connectivity test message matching the reference UI format:
 * `<exitIp> - <countryCode> (<countryName>) - <latencyMs>ms`.
 */
export function formatProxyTestOkMessage(
  payload: ParsedProbePayload,
  latencyMs: number,
): string {
  return `${payload.ip} - ${payload.countryCode} (${payload.countryName}) - ${latencyMs}ms`;
}

interface FailureClassification {
  readonly classification: Extract<TestLogClassification, 'failed' | 'error'>;
  readonly errorMessage: string;
  readonly guidance: string;
}

function classifyHttpFailure(statusCode: number): FailureClassification {
  if (statusCode === 407) {
    return {
      classification: 'failed',
      errorMessage: 'Proxy authentication failed (HTTP 407)',
      guidance: 'Verify proxy credentials and retry',
    };
  }
  return {
    classification: 'failed',
    errorMessage: `Probe returned HTTP ${statusCode}`,
    guidance: 'Verify proxy reachability and probe endpoint configuration',
  };
}

function classifyThrownFailure(
  error: unknown,
  proxy: ProxyRecord,
  redactor: SecretRedactor,
): FailureClassification {
  if (error instanceof ProxyProbeTimeoutError) {
    return {
      classification: 'failed',
      errorMessage: scrubMessageForProxy(error.message, proxy, redactor),
      guidance: 'Verify proxy host, port, and network reachability',
    };
  }
  if (error instanceof ProxyProbePayloadError) {
    return {
      classification: 'failed',
      errorMessage: scrubMessageForProxy(error.message, proxy, redactor),
      guidance: 'Verify probe endpoint returns JSON with ip, countryCode, and countryName',
    };
  }
  if (error instanceof ProxyTransportError) {
    const scrubbedTransportError = scrubMessageForProxy(error.message, proxy, redactor);
    if (error.code === 'proxy_auth_failed' || error.statusCode === 407) {
      return {
        classification: 'failed',
        errorMessage: scrubbedTransportError,
        guidance: 'Verify proxy credentials and retry',
      };
    }
    if (error.code === 'response_too_large') {
      return {
        classification: 'failed',
        errorMessage: scrubbedTransportError,
        guidance: 'Verify probe endpoint returns JSON with ip, countryCode, and countryName',
      };
    }
    return {
      classification: 'failed',
      errorMessage: scrubbedTransportError,
      guidance: 'Verify proxy host, port, and network reachability',
    };
  }

  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error);
  const scrubbed = scrubMessageForProxy(
    rawMessage.trim().length > 0 ? rawMessage : 'Proxy connectivity test failed',
    proxy,
    redactor,
  );
  const mentions407 = /\b407\b/.test(scrubbed);

  return {
    classification: 'failed',
    errorMessage: scrubbed,
    guidance: mentions407
      ? 'Verify proxy credentials and retry'
      : 'Verify proxy host, port, and network reachability',
  };
}

/**
 * Connectivity tester for registered HTTP proxies. Executes probes through a configurable
 * {@link ProbeTransport}, enforces per-proxy timeouts and bounded batch concurrency, persists
 * patch-only `lastTest` updates in {@link ProxyRegistry}, and appends redacted diagnostic
 * entries to {@link TestLogStore}.
 */
export class ProxyTester {
  private readonly proxyRegistry: ProxyRegistry;
  private readonly testLogStore: TestLogStore;
  private readonly logger: StationLogger | undefined;
  private readonly redactor: SecretRedactor;
  private readonly transport: ProbeTransport;
  private readonly probeUrl: string;
  private readonly timeoutMs: number;
  private readonly concurrency: number;
  private readonly clock: ProxyClock;
  private readonly nowMs: () => number;

  constructor(options: ProxyTesterOptions) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROXY_TEST_TIMEOUT_MS;
    const concurrency = options.concurrency ?? DEFAULT_PROXY_TEST_CONCURRENCY;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`timeoutMs must be a positive integer, got ${timeoutMs}`);
    }
    if (!Number.isInteger(concurrency) || concurrency <= 0) {
      throw new Error(`concurrency must be a positive integer, got ${concurrency}`);
    }

    this.proxyRegistry = options.proxyRegistry;
    this.testLogStore = options.testLogStore;
    this.logger = options.logger;
    this.redactor = options.redactor ?? options.logger?.redactor ?? new SecretRedactor();
    this.transport =
      options.transport ??
      new ProxyTransport({
        proxyRegistry: this.proxyRegistry,
        logger: this.logger,
        redactor: this.redactor,
        defaultTimeoutMs: timeoutMs,
        maxResponseBytes: MAX_PROBE_BODY_BYTES,
      });
    this.probeUrl = options.probeUrl ?? DEFAULT_PROBE_URL;
    this.timeoutMs = timeoutMs;
    this.concurrency = concurrency;
    this.clock = options.clock ?? (() => new Date());
    this.nowMs = options.nowMs ?? (() => performance.now());
  }

  /**
   * Tests a single registered proxy by ID, updates its `lastTest` atomically, and appends a
   * `testType: "proxy"` entry to `storage/test-logs.json`. Returns `null` if the proxy ID
   * does not exist.
   */
  async testProxy(id: string): Promise<SingleProxyTestOutcome | null> {
    const proxy = await this.proxyRegistry.getProxyInternal(id);
    if (proxy === null) {
      return null;
    }
    return this.testProxyRecord(proxy);
  }

  /**
   * Tests all currently registered proxies using a bounded worker pool capped at
   * `concurrency` (default 4). Partial failures never abort remaining proxies, and one
   * `TestLogEntry` is persisted per tested proxy.
   */
  async testAllProxies(): Promise<TestAllProxiesOutcome> {
    const proxies = await this.proxyRegistry.listProxiesInternal();
    if (proxies.length === 0) {
      return {
        results: [],
        summary: {
          total: 0,
          ok: 0,
          failed: 0,
        },
      };
    }

    const orderedResults: Array<SingleProxyTestOutcome | undefined> = new Array(proxies.length);
    let nextIndex = 0;

    const workerCount = Math.min(this.concurrency, proxies.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const currentIndex = nextIndex;
        if (currentIndex >= proxies.length) {
          return;
        }
        nextIndex += 1;
        const proxy = proxies[currentIndex];
        if (proxy === undefined) {
          continue;
        }
        orderedResults[currentIndex] = await this.testProxyRecord(proxy);
      }
    });

    await Promise.all(workers);

    const results: SingleProxyTestOutcome[] = [];
    let ok = 0;
    let failed = 0;
    for (const outcome of orderedResults) {
      if (outcome === undefined) {
        continue;
      }
      results.push(outcome);
      if (outcome.result.status === 'ok') {
        ok += 1;
      } else {
        failed += 1;
      }
    }

    return {
      results,
      summary: {
        total: results.length,
        ok,
        failed,
      },
    };
  }

  private async testProxyRecord(proxy: ProxyRecord): Promise<SingleProxyTestOutcome> {
    const startMs = this.nowMs();

    let result: ProxyTestResult;
    let classification: TestLogClassification;
    let message: string;
    let guidance: string | null;

    try {
      const response = await this.transport.executeProbe({
        proxy,
        url: this.probeUrl,
        timeoutMs: this.timeoutMs,
      });
      const latencyMs = Math.max(0, Math.round(this.nowMs() - startMs));
      const testedAt = this.clock().toISOString();

      if (response.statusCode !== 200) {
        const failure = classifyHttpFailure(response.statusCode);
        classification = failure.classification;
        message = failure.errorMessage;
        guidance = failure.guidance;
        result = {
          status: 'failed',
          exitIp: null,
          countryCode: null,
          countryName: null,
          latencyMs,
          testedAt,
          error: failure.errorMessage,
        };
      } else {
        const payload = parseProbeResponse(response.body);
        classification = 'ok';
        message = formatProxyTestOkMessage(payload, latencyMs);
        guidance = null;
        result = {
          status: 'ok',
          exitIp: payload.ip,
          countryCode: payload.countryCode,
          countryName: payload.countryName,
          latencyMs,
          testedAt,
          error: null,
        };
      }
    } catch (error: unknown) {
      const latencyMs = Math.max(0, Math.round(this.nowMs() - startMs));
      const testedAt = this.clock().toISOString();
      const failure = classifyThrownFailure(error, proxy, this.redactor);
      classification = failure.classification;
      message = failure.errorMessage;
      guidance = failure.guidance;
      result = {
        status: 'failed',
        exitIp: null,
        countryCode: null,
        countryName: null,
        latencyMs,
        testedAt,
        error: failure.errorMessage,
      };
    }

    const patchedProxy = await this.proxyRegistry.patchLastTest(proxy.id, result);
    const maskedProxy: MaskedProxyRecord =
      patchedProxy ??
      maskProxy({
        ...proxy,
        lastTest: result,
      });

    const testLog = await this.testLogStore.append({
      at: result.testedAt ?? this.clock().toISOString(),
      testType: 'proxy',
      accountId: null,
      proxyId: proxy.id,
      route: 'proxy',
      classification,
      durationMs: result.latencyMs ?? 0,
      message,
      guidance,
    });

    this.logger?.info('Completed proxy connectivity test', {
      proxyId: proxy.id,
      status: result.status,
      classification,
      latencyMs: result.latencyMs,
    });

    return {
      proxy: maskedProxy,
      result,
      testLog,
    };
  }
}
