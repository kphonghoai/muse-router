/** Supported hash routes for the Muse Station Admin Dashboard screens (5 reference + Jobs + Batch + Vault + Intake). */
export type DashboardRouteHash =
  | '#/'
  | '#/accounts'
  | '#/proxies'
  | '#/test-log'
  | '#/jobs'
  | '#/batch'
  | '#/vault'
  | '#/intake';

/** Navigation entry descriptor rendered in the persistent Admin Dashboard sidebar. */
export interface NavItemDefinition {
  readonly hash: DashboardRouteHash;
  readonly label: string;
  readonly title: string;
}

/** Result returned by {@link resolveHashRoute}. */
export interface ResolvedHashRoute {
  readonly route: DashboardRouteHash;
  readonly redirected: boolean;
  readonly navItem: NavItemDefinition;
}

/** Injectable browser location/event adapter used by {@link HashRouter}. */
export interface HashRouterHost {
  getHash(): string;
  setHash(nextHash: string): void;
  addHashChangeListener(listener: () => void): void;
  removeHashChangeListener(listener: () => void): void;
}

/** Listener callback invoked whenever the active hash route changes. */
export type RouteChangeListener = (
  route: DashboardRouteHash,
  navItem: NavItemDefinition,
) => void;

const DASHBOARD_HOME_NAV: NavItemDefinition = {
  hash: '#/',
  label: 'Dashboard',
  title: 'Dashboard',
};

/**
 * Navigation entries replicating the reference Muse Router board (no licensing route),
 * plus the operator `Job Video` screen added so persisted job failures are visible,
 * and the operator `Kho tài khoản` credential-vault screen.
 */
export const NAV_ITEMS: readonly NavItemDefinition[] = [
  DASHBOARD_HOME_NAV,
  {
    hash: '#/accounts',
    label: 'Account Pool',
    title: 'Account Pool',
  },
  {
    hash: '#/proxies',
    label: 'Proxy',
    title: 'Quản lý Proxy',
  },
  {
    hash: '#/test-log',
    label: 'Nhật ký Test',
    title: 'Nhật ký Test',
  },
  {
    hash: '#/jobs',
    label: 'Job Video',
    title: 'Danh sách Job Video',
  },
  {
    hash: '#/batch',
    label: 'Tạo hàng loạt',
    title: 'Tạo hàng loạt',
  },
  {
    hash: '#/vault',
    label: 'Kho tài khoản',
    title: 'Kho tài khoản',
  },
  {
    hash: '#/intake',
    label: 'Thêm nick mới',
    title: 'Thêm nick mới',
  },
];

const NAV_BY_HASH: Readonly<Record<string, NavItemDefinition>> = Object.fromEntries(
  NAV_ITEMS.map((item) => [item.hash, item]),
);

function normalizeRawHashPath(rawHash: string): string {
  const trimmed = rawHash.trim();
  if (trimmed.length === 0 || trimmed === '#') {
    return '#/';
  }

  const withPrefix = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
  const queryIndex = withPrefix.indexOf('?');
  const withoutQuery = queryIndex === -1 ? withPrefix : withPrefix.slice(0, queryIndex);

  if (withoutQuery === '#' || withoutQuery === '#/') {
    return '#/';
  }

  return withoutQuery.endsWith('/') ? withoutQuery.slice(0, -1) : withoutQuery;
}

/**
 * Resolves any raw URL hash to one of the canonical dashboard routes.
 * Empty, unknown, or legacy hashes always redirect cleanly to `#/`.
 */
export function resolveHashRoute(rawHash: string): ResolvedHashRoute {
  const normalized = normalizeRawHashPath(rawHash);
  const matched = NAV_BY_HASH[normalized];

  if (matched !== undefined) {
    const trimmed = rawHash.trim();
    const withoutQuery = trimmed.includes('?') ? trimmed.slice(0, trimmed.indexOf('?')) : trimmed;
    return {
      route: matched.hash,
      redirected: withoutQuery !== matched.hash,
      navItem: matched,
    };
  }

  return {
    route: '#/',
    redirected: true,
    navItem: DASHBOARD_HOME_NAV,
  };
}

/**
 * Creates a {@link HashRouterHost} backed by the browser `window` object.
 */
export function createBrowserRouterHost(win: Window = window): HashRouterHost {
  return {
    getHash: () => win.location.hash,
    setHash: (nextHash: string) => {
      if (win.location.hash !== nextHash) {
        win.location.hash = nextHash;
      }
    },
    addHashChangeListener: (listener: () => void) => {
      win.addEventListener('hashchange', listener);
    },
    removeHashChangeListener: (listener: () => void) => {
      win.removeEventListener('hashchange', listener);
    },
  };
}

/**
 * Lightweight client-side hash router managing the Admin Dashboard routes.
 */
export class HashRouter {
  private readonly host: HashRouterHost;
  private readonly listeners = new Set<RouteChangeListener>();
  private currentRoute: DashboardRouteHash = '#/';
  private currentNavItem: NavItemDefinition = DASHBOARD_HOME_NAV;
  private started = false;

  private readonly onHashChange = (): void => {
    this.syncFromHost(true);
  };

  constructor(host?: HashRouterHost) {
    this.host = host ?? createBrowserRouterHost();
  }

  /** Returns the currently active canonical dashboard hash route. */
  getCurrentRoute(): DashboardRouteHash {
    return this.currentRoute;
  }

  /** Returns the {@link NavItemDefinition} for the active route. */
  getCurrentNavItem(): NavItemDefinition {
    return this.currentNavItem;
  }

  /** Subscribes a route-change listener and returns an unsubscribe handle. */
  subscribe(listener: RouteChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Starts listening to hash changes and resolves/normalizes the initial route. */
  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.host.addHashChangeListener(this.onHashChange);
    this.syncFromHost(true);
  }

  /** Detaches hashchange listeners from the router host. */
  stop(): void {
    if (!this.started) {
      return;
    }
    this.started = false;
    this.host.removeHashChangeListener(this.onHashChange);
  }

  /** Navigates programmatically to one of the canonical routes. */
  navigate(hash: DashboardRouteHash): void {
    const resolved = resolveHashRoute(hash);
    if (this.host.getHash() !== resolved.route) {
      this.host.setHash(resolved.route);
    }
    this.applyResolved(resolved, true);
  }

  private syncFromHost(forceNotify: boolean): void {
    const resolved = resolveHashRoute(this.host.getHash());
    if (resolved.redirected) {
      this.host.setHash(resolved.route);
    }
    this.applyResolved(resolved, forceNotify);
  }

  private applyResolved(resolved: ResolvedHashRoute, notify: boolean): void {
    const changed = this.currentRoute !== resolved.route;
    this.currentRoute = resolved.route;
    this.currentNavItem = resolved.navItem;

    if (notify || changed) {
      for (const listener of this.listeners) {
        listener(this.currentRoute, this.currentNavItem);
      }
    }
  }
}
