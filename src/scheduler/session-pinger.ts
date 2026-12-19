import type { AccountRecord, KeepAliveStatus } from '../pool/types.ts';

/** Concrete ping outcome statuses produced by a {@link SessionPinger}. */
export type KeepAlivePingStatus = Exclude<KeepAliveStatus, 'unknown'>;

/** Diagnostic result returned by a single account keep-alive ping. */
export interface KeepAlivePingResult {
  readonly status: KeepAlivePingStatus;
  readonly message?: string;
  readonly latencyMs?: number;
}

/** Boundary interface for checking whether an imported Muse account session is still active. */
export interface SessionPinger {
  ping(account: AccountRecord): Promise<KeepAlivePingResult>;
}

/** Custom resolver callback used by {@link MockSessionPinger} to simulate per-account outcomes. */
export type MockPingResolver = (
  account: AccountRecord,
) => KeepAlivePingResult | Promise<KeepAlivePingResult>;

/** Configuration options for {@link MockSessionPinger}. */
export interface MockSessionPingerOptions {
  readonly defaultStatus?: KeepAlivePingStatus;
  readonly defaultMessage?: string;
  readonly defaultLatencyMs?: number;
  readonly overrides?: Readonly<Record<string, KeepAlivePingResult>>;
  readonly resolver?: MockPingResolver;
}

/**
 * Deterministic offline {@link SessionPinger} for unit/integration tests and Track 1 runtime.
 * Performs zero external network requests.
 */
export class MockSessionPinger implements SessionPinger {
  private readonly defaultStatus: KeepAlivePingStatus;
  private readonly defaultMessage: string | undefined;
  private readonly defaultLatencyMs: number;
  private readonly overrides = new Map<string, KeepAlivePingResult>();
  private readonly resolver: MockPingResolver | undefined;
  private readonly pingedAccountIds: string[] = [];

  constructor(options: MockSessionPingerOptions = {}) {
    this.defaultStatus = options.defaultStatus ?? 'ok';
    this.defaultMessage = options.defaultMessage;
    this.defaultLatencyMs = options.defaultLatencyMs ?? 1;
    this.resolver = options.resolver;

    if (options.overrides !== undefined) {
      for (const [accountId, result] of Object.entries(options.overrides)) {
        this.overrides.set(accountId, { ...result });
      }
    }
  }

  /** Configures a deterministic mock ping result for a specific account ID. */
  setAccountOutcome(accountId: string, result: KeepAlivePingResult): void {
    this.overrides.set(accountId, { ...result });
  }

  /** Removes a previously configured per-account outcome override. */
  clearAccountOutcome(accountId: string): void {
    this.overrides.delete(accountId);
  }

  /** Returns the ordered list of account IDs pinged so far (never includes raw cookies). */
  getPingedAccountIds(): readonly string[] {
    return this.pingedAccountIds.slice();
  }

  /** Clears recorded ping history. */
  resetHistory(): void {
    this.pingedAccountIds.length = 0;
  }

  /** Simulates a keep-alive ping without making any network request. */
  async ping(account: AccountRecord): Promise<KeepAlivePingResult> {
    this.pingedAccountIds.push(account.id);

    const override = this.overrides.get(account.id);
    if (override !== undefined) {
      return { ...override };
    }

    if (this.resolver !== undefined) {
      return await this.resolver(account);
    }

    return {
      status: this.defaultStatus,
      ...(this.defaultMessage !== undefined ? { message: this.defaultMessage } : {}),
      latencyMs: this.defaultLatencyMs,
    };
  }
}
