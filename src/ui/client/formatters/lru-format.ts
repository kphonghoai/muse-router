import type { MaskedAccountItem } from '../api-client.ts';

/** Visual and ordering metadata for an account's LRU rotation position. */
export interface AccountLruIndicator {
  readonly eligible: boolean;
  readonly rank: number | null;
  readonly isNextUp: boolean;
  readonly badgeText: string;
  readonly badgeClass: 'badge--ok' | 'badge--muted' | 'badge--error';
  readonly lastUsedText: string;
  readonly reasonText: string | null;
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function compareIsoTimestamps(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return leftMs - rightMs;
  }
  return compareStrings(left, right);
}

/**
 * Returns `true` when an account participates in LRU rotation
 * (`enabled === true` and `keepAlive.lastStatus !== 'session_expired'`).
 */
export function isAccountEligibleForLru(account: MaskedAccountItem): boolean {
  return account.enabled && account.keepAlive.lastStatus !== 'session_expired';
}

/**
 * Comparator matching backend `AccountPool.pickAccount()` priority:
 * never-used accounts first, then oldest `lastUsedAt`, then oldest `createdAt`, then `id`.
 */
export function compareAccountLruPriority(
  left: MaskedAccountItem,
  right: MaskedAccountItem,
): number {
  const leftUsed = left.stats.lastUsedAt;
  const rightUsed = right.stats.lastUsedAt;

  if (leftUsed === null && rightUsed !== null) {
    return -1;
  }
  if (leftUsed !== null && rightUsed === null) {
    return 1;
  }
  if (leftUsed !== null && rightUsed !== null) {
    const usedDiff = compareIsoTimestamps(leftUsed, rightUsed);
    if (usedDiff !== 0) {
      return usedDiff;
    }
  }

  const createdDiff = compareIsoTimestamps(left.createdAt, right.createdAt);
  if (createdDiff !== 0) {
    return createdDiff;
  }

  return compareStrings(left.id, right.id);
}

/**
 * Formats an ISO timestamp for compact tabular LRU / keep-alive display.
 */
export function formatLruTimestamp(iso: string | null): string {
  if (iso === null || iso.trim().length === 0) {
    return 'Chưa dùng';
  }
  const trimmed = iso.trim();
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(trimmed);
  if (match !== null && match[1] !== undefined && match[2] !== undefined) {
    return `${match[1]} ${match[2]}`;
  }
  return trimmed;
}

/**
 * Computes the deterministic LRU rotation map for all accounts in the pool.
 * Eligible enabled accounts receive 1-based ranks (`#1 · Kế tiếp`, `#2`, ...);
 * disabled or session-expired accounts are explicitly excluded (`Ngoài LRU`).
 */
export function computeAccountLruMap(
  accounts: readonly MaskedAccountItem[],
): ReadonlyMap<string, AccountLruIndicator> {
  const eligible = accounts.filter(isAccountEligibleForLru).slice().sort(compareAccountLruPriority);
  const rankById = new Map<string, number>();

  for (let index = 0; index < eligible.length; index += 1) {
    const account = eligible[index];
    if (account !== undefined) {
      rankById.set(account.id, index + 1);
    }
  }

  const indicators = new Map<string, AccountLruIndicator>();
  for (const account of accounts) {
    const rank = rankById.get(account.id) ?? null;
    const lastUsedText = formatLruTimestamp(account.stats.lastUsedAt);

    if (rank !== null) {
      const isNextUp = rank === 1;
      indicators.set(account.id, {
        eligible: true,
        rank,
        isNextUp,
        badgeText: isNextUp ? '#1 · Kế tiếp' : `#${rank}`,
        badgeClass: isNextUp ? 'badge--ok' : 'badge--muted',
        lastUsedText,
        reasonText: null,
      });
      continue;
    }

    const isExpired = account.keepAlive.lastStatus === 'session_expired';
    const reasonText = isExpired
      ? 'Hết phiên'
      : account.disabledReason !== null && account.disabledReason.trim().length > 0
        ? `Đã tắt (${account.disabledReason.trim()})`
        : 'Đã tắt';

    indicators.set(account.id, {
      eligible: false,
      rank: null,
      isNextUp: false,
      badgeText: 'Ngoài LRU',
      badgeClass: isExpired ? 'badge--error' : 'badge--muted',
      lastUsedText,
      reasonText,
    });
  }

  return indicators;
}
