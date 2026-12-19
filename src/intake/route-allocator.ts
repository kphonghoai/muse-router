import { validationError } from '../errors/station-error.ts';
import type { MaskedAccountRecord } from '../pool/types.ts';
import { DEFAULT_PROXY_ID } from '../pool/types.ts';
import type { EgressRouter } from '../proxy/egress-router.ts';
import type { IntakeRecord, ProtonRouteId } from '../storage/intake-store.ts';
import type { VaultEntryRecord } from '../storage/vault-store.ts';

/** Threshold of nicks on a single Proton route at or above which a crowded-route warning is emitted. */
export const CROWDED_ROUTE_THRESHOLD = 4;

/** Fleet-wide nick count across the 4 Proton routes where adding another Proton route is advised. */
export const FLEET_CAPACITY_ADVISORY_THRESHOLD = 14;

/** Static metadata for a single Proton egress route option. */
export interface ProtonRouteDefinition {
  readonly id: ProtonRouteId;
  readonly label: string;
  readonly region: string;
  readonly proxyUrl: string;
}

/** Ordered list of the 4 Proton egress routes (wireproxy routes listed before LA Direct for tie-breaking). */
export const PROTON_ROUTES: readonly ProtonRouteDefinition[] = [
  {
    id: 'vancouver',
    label: 'Vancouver',
    region: 'Vancouver, Canada',
    proxyUrl: 'socks5://127.0.0.1:19002',
  },
  {
    id: 'tokyo',
    label: 'Tokyo',
    region: 'Tokyo, Japan',
    proxyUrl: 'socks5://127.0.0.1:19003',
  },
  {
    id: 'singapore',
    label: 'Singapore',
    region: 'Singapore, SG',
    proxyUrl: 'socks5://127.0.0.1:19004',
  },
  {
    id: 'direct',
    label: 'LA Direct',
    region: 'Los Angeles (Host Tunnel)',
    proxyUrl: DEFAULT_PROXY_ID,
  },
];

const ROUTE_BY_ID: ReadonlyMap<ProtonRouteId, ProtonRouteDefinition> = new Map(
  PROTON_ROUTES.map((route) => [route.id, route]),
);

const ROUTE_BY_PROXY_URL: ReadonlyMap<string, ProtonRouteId> = new Map([
  [DEFAULT_PROXY_ID, 'direct'],
  ['socks5://127.0.0.1:19002', 'vancouver'],
  ['socks5://127.0.0.1:19003', 'tokyo'],
  ['socks5://127.0.0.1:19004', 'singapore'],
]);

const ROUTE_ALIASES: ReadonlyMap<string, ProtonRouteId> = new Map([
  ['direct', 'direct'],
  ['la', 'direct'],
  ['la_direct', 'direct'],
  ['la-direct', 'direct'],
  ['los_angeles', 'direct'],
  ['los-angeles', 'direct'],
  ['vancouver', 'vancouver'],
  ['tokyo', 'tokyo'],
  ['singapore', 'singapore'],
]);

const GA_CON_NAMES: Readonly<Record<number, string>> = {
  1: 'Đại Ca',
  2: 'Nhị Ca',
  3: 'Tam Đệ',
  4: 'Tứ Muội',
  5: 'Ngũ Long',
  6: 'Lục Bảo',
  7: 'Thất Tinh',
  8: 'Bát Tiên',
  9: 'Cửu Vĩ',
  10: 'Tiểu Thập',
  11: 'Thập Nhất',
  12: 'Thập Nhị',
  13: 'Thập Tam',
  14: 'Thập Tứ',
  15: 'Thập Ngũ',
  16: 'Thập Lục',
  17: 'Thập Thất',
  18: 'Thập Bát',
  19: 'Thập Cửu',
  20: 'Nhị Thập',
};

/** Per-route count and crowded-status snapshot computed across pool + vault. */
export interface RouteAllocationEntry {
  readonly id: ProtonRouteId;
  readonly label: string;
  readonly region: string;
  readonly proxyUrl: string;
  readonly poolCount: number;
  readonly vaultCount: number;
  readonly totalCount: number;
  readonly recommended: boolean;
  readonly crowded: boolean;
  readonly warning: string | null;
}

/** Full route allocator recommendation snapshot for the 4 Proton routes. */
export interface RouteAllocationSnapshot {
  readonly recommendedRoute: ProtonRouteId;
  readonly totalFleetCount: number;
  readonly crowdedThreshold: number;
  readonly capacityAdvisoryThreshold: number;
  readonly capacityWarning: string | null;
  readonly routes: readonly RouteAllocationEntry[];
}

/** Suggested next Station slot (`MUSE##`), Gà Con name, and Station label (`MUSE## - email`). */
export interface NextSlotSuggestion {
  readonly slotNumber: number;
  readonly slot: string;
  readonly proposedName: string;
}

/** Inputs required by {@link computeRouteAllocation}. */
export interface ComputeRouteAllocationInput {
  readonly accounts: readonly MaskedAccountRecord[];
  readonly vaultEntries: readonly VaultEntryRecord[];
  readonly intakes: readonly IntakeRecord[];
  readonly egressRouter: EgressRouter;
}

/** Normalizes a raw user/API route string into one of the 4 canonical {@link ProtonRouteId} values. */
export function normalizeProtonRouteId(rawRoute: unknown): ProtonRouteId {
  if (typeof rawRoute !== 'string') {
    throw validationError('Field "route" must be a string', { param: 'route' });
  }
  const normalized = ROUTE_ALIASES.get(rawRoute.trim().toLowerCase());
  if (normalized === undefined) {
    throw validationError(
      'Field "route" must be one of: direct (LA Direct), vancouver, tokyo, singapore',
      { param: 'route' },
    );
  }
  return normalized;
}

/** Looks up static metadata for a canonical {@link ProtonRouteId}. */
export function getProtonRouteDefinition(routeId: ProtonRouteId): ProtonRouteDefinition {
  const found = ROUTE_BY_ID.get(routeId);
  if (found !== undefined) {
    return found;
  }
  return {
    id: 'direct',
    label: 'LA Direct',
    region: 'Los Angeles (Host Tunnel)',
    proxyUrl: DEFAULT_PROXY_ID,
  };
}

function parseRouteFromVaultNote(note: string): ProtonRouteId | null {
  const match = /\broute\s*:\s*([a-z_-]+)/i.exec(note);
  if (match === null || match[1] === undefined) {
    return null;
  }
  return ROUTE_ALIASES.get(match[1].toLowerCase()) ?? null;
}

function isVaultEntryLinkedToPool(
  entry: VaultEntryRecord,
  accountsById: ReadonlyMap<string, MaskedAccountRecord>,
  accounts: readonly MaskedAccountRecord[],
): boolean {
  if (entry.accountId !== null && accountsById.has(entry.accountId)) {
    return true;
  }
  const needle = entry.email.trim().toLowerCase();
  if (needle.length === 0) {
    return false;
  }
  return accounts.some((account) => account.label.toLowerCase().includes(needle));
}

function resolveAccountProtonRoute(
  account: MaskedAccountRecord,
  egressRouter: EgressRouter,
): ProtonRouteId | null {
  const resolved = egressRouter.resolveRoute(account);
  const key = resolved.mode === 'direct' ? DEFAULT_PROXY_ID : resolved.proxyId;
  return ROUTE_BY_PROXY_URL.get(key) ?? null;
}

/**
 * Counts existing nicks across the 4 Proton routes from both Account Pool and unlinked Vault/Intake
 * entries without double-counting linked records, recommends the least-loaded route, and produces
 * crowded-route warnings.
 */
export function computeRouteAllocation(
  input: ComputeRouteAllocationInput,
): RouteAllocationSnapshot {
  const poolCounts = new Map<ProtonRouteId, number>();
  const vaultCounts = new Map<ProtonRouteId, number>();
  for (const route of PROTON_ROUTES) {
    poolCounts.set(route.id, 0);
    vaultCounts.set(route.id, 0);
  }

  const accountsById = new Map<string, MaskedAccountRecord>();
  for (const account of input.accounts) {
    accountsById.set(account.id, account);
    const routeId = resolveAccountProtonRoute(account, input.egressRouter);
    if (routeId !== null) {
      poolCounts.set(routeId, (poolCounts.get(routeId) ?? 0) + 1);
    }
  }

  const activeIntakeByVaultId = new Map<string, IntakeRecord>();
  const activeIntakeByEmail = new Map<string, IntakeRecord>();
  for (const intake of input.intakes) {
    if (intake.status === 'failed') {
      continue;
    }
    if (intake.vaultEntryId !== null && !activeIntakeByVaultId.has(intake.vaultEntryId)) {
      activeIntakeByVaultId.set(intake.vaultEntryId, intake);
    }
    const cleanEmail = intake.email.trim().toLowerCase();
    if (cleanEmail.length > 0 && !activeIntakeByEmail.has(cleanEmail)) {
      activeIntakeByEmail.set(cleanEmail, intake);
    }
  }

  const countedVaultIds = new Set<string>();
  const countedEmails = new Set<string>();

  for (const vaultEntry of input.vaultEntries) {
    if (isVaultEntryLinkedToPool(vaultEntry, accountsById, input.accounts)) {
      continue;
    }
    const cleanEmail = vaultEntry.email.trim().toLowerCase();
    const matchedIntake =
      activeIntakeByVaultId.get(vaultEntry.id) ??
      (cleanEmail.length > 0 ? activeIntakeByEmail.get(cleanEmail) : undefined);
    const routeId = matchedIntake?.route ?? parseRouteFromVaultNote(vaultEntry.note);
    if (routeId !== null) {
      vaultCounts.set(routeId, (vaultCounts.get(routeId) ?? 0) + 1);
      countedVaultIds.add(vaultEntry.id);
      if (cleanEmail.length > 0) {
        countedEmails.add(cleanEmail);
      }
    }
  }

  for (const intake of input.intakes) {
    if (intake.status === 'failed') {
      continue;
    }
    const cleanEmail = intake.email.trim().toLowerCase();
    const alreadyInPool = input.accounts.some((account) =>
      account.label.toLowerCase().includes(cleanEmail),
    );
    if (
      alreadyInPool ||
      (intake.vaultEntryId !== null && countedVaultIds.has(intake.vaultEntryId)) ||
      (cleanEmail.length > 0 && countedEmails.has(cleanEmail))
    ) {
      continue;
    }
    vaultCounts.set(intake.route, (vaultCounts.get(intake.route) ?? 0) + 1);
    if (cleanEmail.length > 0) {
      countedEmails.add(cleanEmail);
    }
  }

  let recommendedRoute: ProtonRouteId = PROTON_ROUTES[0]?.id ?? 'vancouver';
  let minTotal = Number.POSITIVE_INFINITY;
  for (const route of PROTON_ROUTES) {
    const total = (poolCounts.get(route.id) ?? 0) + (vaultCounts.get(route.id) ?? 0);
    if (total < minTotal) {
      minTotal = total;
      recommendedRoute = route.id;
    }
  }

  const recommendedDef = getProtonRouteDefinition(recommendedRoute);
  const routes: RouteAllocationEntry[] = PROTON_ROUTES.map((route) => {
    const poolCount = poolCounts.get(route.id) ?? 0;
    const vaultCount = vaultCounts.get(route.id) ?? 0;
    const totalCount = poolCount + vaultCount;
    const crowded = totalCount >= CROWDED_ROUTE_THRESHOLD;
    const warning = crowded
      ? `Route ${route.label} đang đông (${totalCount} nick) — nên chọn ${recommendedDef.label} (${minTotal} nick)`
      : null;

    return {
      id: route.id,
      label: route.label,
      region: route.region,
      proxyUrl: route.proxyUrl,
      poolCount,
      vaultCount,
      totalCount,
      recommended: route.id === recommendedRoute,
      crowded,
      warning,
    };
  });

  const totalFleetCount = routes.reduce((sum, item) => sum + item.totalCount, 0);
  const capacityWarning =
    totalFleetCount >= FLEET_CAPACITY_ADVISORY_THRESHOLD
      ? `Fleet đã đạt ${totalFleetCount} nick trên 4 route Proton — cân nhắc thêm route Proton mới trước khi nạp thêm nick.`
      : null;

  return {
    recommendedRoute,
    totalFleetCount,
    crowdedThreshold: CROWDED_ROUTE_THRESHOLD,
    capacityAdvisoryThreshold: FLEET_CAPACITY_ADVISORY_THRESHOLD,
    capacityWarning,
    routes,
  };
}

/** Returns a warning string if the selected route is crowded or if fleet capacity is high. */
export function buildSelectedRouteWarning(
  allocation: RouteAllocationSnapshot,
  selectedRoute: ProtonRouteId,
): string | null {
  const entry = allocation.routes.find((item) => item.id === selectedRoute);
  const warnings: string[] = [];
  if (entry?.warning !== null && entry?.warning !== undefined) {
    warnings.push(entry.warning);
  }
  if (allocation.capacityWarning !== null) {
    warnings.push(allocation.capacityWarning);
  }
  return warnings.length > 0 ? warnings.join(' ') : null;
}

/** Suggests the next `MUSE##` slot code and Gà Con name from existing pool, vault, and intake records. */
export function suggestNextSlotAndName(input: {
  readonly accounts: readonly MaskedAccountRecord[];
  readonly vaultEntries: readonly VaultEntryRecord[];
  readonly intakes: readonly IntakeRecord[];
}): NextSlotSuggestion {
  let maxSlotNumber = 0;
  const labels = [
    ...input.accounts.map((item) => item.label),
    ...input.vaultEntries.map((item) => item.label),
    ...input.intakes.map((item) => item.slot),
  ];

  for (const label of labels) {
    const match = /\bMUSE\s*0*(\d+)\b/i.exec(label);
    if (match !== null && match[1] !== undefined) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isInteger(parsed) && parsed > maxSlotNumber) {
        maxSlotNumber = parsed;
      }
    }
  }

  const slotNumber = maxSlotNumber + 1;
  const slot = `MUSE${String(slotNumber).padStart(2, '0')}`;
  const proposedName = GA_CON_NAMES[slotNumber] ?? `Gà Con #${slotNumber}`;

  return {
    slotNumber,
    slot,
    proposedName,
  };
}

/** Formats the canonical Station account label `MUSE## - email`. */
export function formatStationAccountLabel(slot: string, email: string): string {
  return `${slot.trim().toUpperCase()} - ${email.trim().toLowerCase()}`;
}
