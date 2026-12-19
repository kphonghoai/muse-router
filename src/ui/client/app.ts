import {
  AdminApiClient,
  type TelemetryTimeRangeKey,
} from './api-client.ts';
import { escapeSafeText, sanitizeDisplayText } from './dom-utils.ts';
import {
  type DashboardRouteHash,
  HashRouter,
  type HashRouterHost,
  type NavItemDefinition,
} from './router.ts';
import {
  submitCookieFieldsImport,
  submitCookieStringImport,
} from './views/account-import-forms.ts';
import {
  type AccountPoolPageState,
  assignAccountProxy,
  bindAccountPoolPageEvents,
  createAccountPoolPageState,
  loadAccountPoolPageData,
  renderAccountPoolPageHtml,
} from './views/account-pool-page.ts';
import {
  deleteAccountAndRefresh,
  exportAccountPoolWithDownload,
  importAccountPoolJsonText,
  toggleAccountEnabled,
  triggerAccountDiagnosticTest,
  type DownloadAdapter,
} from './views/account-pool-table.ts';
import {
  type ClipboardLike,
  type DashboardHomeViewState,
  type DelegatedEventRoot,
  bindDashboardHomeEvents,
  computeBaseUrl,
  copyTextToClipboard,
  formatCdpIndicator,
  loadDashboardHomeData,
  renderDashboardHomeHtml,
  renderDashboardTelemetryRegionHtml,
} from './views/dashboard-home.ts';
import {
  submitBulkProxyImport,
  submitSingleProxyForm,
} from './views/proxy-forms.ts';
import {
  type ProxyPageState,
  bindProxyPageEvents,
  createProxyPageState,
  deleteProxyAndRefresh,
  loadProxyPageData,
  renderProxyPageHtml,
  testAllProxiesBatch,
  testSingleProxy,
} from './views/proxy-page.ts';
import {
  type BatchPageState,
  bindBatchPageEvents,
  createBatchPageState,
  dismissBatchEngineNotice,
  loadBatchPageData,
  refreshBatchPageAccounts,
  renderBatchPageHtml,
  syncBatchTopicPreviewDom,
  updateBatchFormatOption,
  updateBatchTopicText,
  updateWorkerAccountBinding,
} from './views/batch-page.ts';
import {
  type TestLogPageState,
  bindTestLogPageEvents,
  createTestLogPageState,
  loadTestLogPageData,
  refreshTestLogPage,
  renderTestLogPageHtml,
} from './views/test-log-page.ts';
import {
  type JobsPageState,
  bindJobsPageEvents,
  createJobsPageState,
  loadJobsPageData,
  refreshJobsPage,
  renderJobsPageHtml,
} from './views/jobs-page.ts';
import {
  type VaultEntryFormValues,
  type VaultPageState,
  bindVaultPageEvents,
  cancelEditVaultEntry,
  createVaultPageState,
  loadVaultPageData,
  refreshVaultPage,
  renderVaultPageHtml,
  startEditVaultEntry,
} from './views/vault-page.ts';
import {
  type IntakePageState,
  type IntakeGmailStartFormValues,
  type IntakeStartFormValues,
  bindIntakePageEvents,
  createIntakePageState,
  loadIntakePageData,
  refreshIntakePage,
  renderIntakePageHtml,
  selectActiveIntake,
  selectIntakeRouteOption,
} from './views/intake-page.ts';

/** Flag indicating the Admin Dashboard client ESM bundle loaded cleanly. */
export const ADMIN_UI_BOOT_READY = true;

/** Minimal element contract used by {@link createBrowserShellAdapter}. */
export interface ShellElementLike extends DelegatedEventRoot {
  innerHTML: string;
  textContent: string | null;
  className: string;
  classList: {
    toggle(token: string, force?: boolean): boolean;
  };
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  querySelector(selector: string): ShellElementLike | null;
}

/** Supported dashboard UI visual themes (`dark` MuseProxy HUD default or `light`). */
export type DashboardTheme = 'dark' | 'light';

const THEME_STORAGE_KEY = 'muse-station-theme';
const LIVE_TELEMETRY_POLL_MS = 4_000;

/** Minimal theme storage adapter accepted by {@link AdminDashboardApp}. */
export interface ThemeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Minimal document contract accepted by {@link createBrowserShellAdapter}. */
export interface ShellDocumentLike {
  readonly documentElement?: {
    setAttribute(name: string, value: string): void;
  } | null;
  getElementById(id: string): ShellElementLike | null;
  querySelectorAll(selector: string): Iterable<ShellElementLike>;
}

/** DOM shell adapter decoupling {@link AdminDashboardApp} from browser globals for unit testing. */
export interface DashboardShellAdapter {
  setViewHtml(html: string): void;
  setTelemetryRegionHtml?(html: string): boolean;
  setTopbarTitle(title: string, route: DashboardRouteHash): void;
  setActiveNav(route: DashboardRouteHash): void;
  setTopbarCdpBadge(
    label: string,
    badgeClass: 'badge--ok' | 'badge--warn' | 'badge--error',
  ): void;
  setHealthStatus(text: string, dotClass: 'status-dot--ok' | 'status-dot--error' | 'status-dot--muted'): void;
  setTheme?(theme: DashboardTheme): void;
  getViewContainer?(): DelegatedEventRoot | null;
  bindRefreshButton?(handler: () => void): () => void;
  bindThemeToggle?(handler: () => void): () => void;
}

/** Options accepted by {@link AdminDashboardApp}. */
export interface AdminDashboardAppOptions {
  readonly apiClient?: AdminApiClient;
  readonly routerHost?: HashRouterHost;
  readonly shellAdapter: DashboardShellAdapter;
  readonly origin?: string;
  readonly clipboard?: ClipboardLike;
  readonly downloadAdapter?: DownloadAdapter;
  readonly themeStorage?: ThemeStorageLike;
  readonly enableLivePolling?: boolean;
}

/**
 * Renders a clean Vietnamese placeholder panel for routes scheduled in subsequent phases
 * so all 5 reference navigation items operate cleanly from Phase 1 onward.
 */
export function renderRoutePlaceholderHtml(navItem: NavItemDefinition): string {
  return (
    '<section class="panel">' +
    '<div class="panel-header">' +
    '<div>' +
    `<h2 class="panel-title">${escapeSafeText(navItem.title)}</h2>` +
    `<p class="panel-subtitle">Route <code class="mono">${escapeSafeText(navItem.hash)}</code> đã sẵn sàng trong khung điều hướng.</p>` +
    '</div>' +
    '<span class="badge badge--muted">Đang hoàn thiện</span>' +
    '</div>' +
    '<p class="muted-text">Màn hình này sẽ được kích hoạt đầy đủ ở các giai đoạn tiếp theo của Admin Dashboard.</p>' +
    '</section>'
  );
}

/**
 * Creates a {@link DashboardShellAdapter} bound to the live browser DOM in `src/ui/public/index.html`.
 */
export function createBrowserShellAdapter(doc: ShellDocumentLike = document): DashboardShellAdapter {
  const viewContainer = doc.getElementById('app-view');
  const titleEl = doc.getElementById('topbar-title');
  const routeEl = doc.getElementById('topbar-route');
  const cdpBadgeEl = doc.getElementById('topbar-cdp-badge');
  const healthPillEl = doc.getElementById('station-health-pill');
  const refreshBtn = doc.getElementById('global-refresh-btn');
  const themeBtn = doc.getElementById('theme-toggle-btn');

  return {
    setViewHtml(html: string): void {
      if (viewContainer !== null) {
        viewContainer.innerHTML = html;
      }
    },
    setTelemetryRegionHtml(html: string): boolean {
      const region = doc.getElementById('telemetry-live-region');
      if (region === null) {
        return false;
      }
      region.innerHTML = html;
      return true;
    },
    setTopbarTitle(title: string, route: DashboardRouteHash): void {
      if (titleEl !== null) {
        titleEl.textContent = title;
      }
      if (routeEl !== null) {
        routeEl.textContent = route;
      }
    },
    setActiveNav(route: DashboardRouteHash): void {
      const links = doc.querySelectorAll('.nav-item[data-route]');
      for (const node of links) {
        const isMatch = node.getAttribute('data-route') === route;
        node.classList.toggle('is-active', isMatch);
        if (isMatch) {
          node.setAttribute('aria-current', 'page');
        } else {
          node.removeAttribute('aria-current');
        }
      }
    },
    setTopbarCdpBadge(label, badgeClass): void {
      if (cdpBadgeEl !== null) {
        cdpBadgeEl.className = `badge ${badgeClass}`;
        cdpBadgeEl.textContent = label;
      }
    },
    setHealthStatus(text, dotClass): void {
      if (healthPillEl !== null) {
        const dot = healthPillEl.querySelector('.status-dot');
        const label = healthPillEl.querySelector('.station-health-text');
        if (dot !== null) {
          dot.className = `status-dot ${dotClass}`;
        }
        if (label !== null) {
          label.textContent = text;
        }
      }
    },
    setTheme(theme: DashboardTheme): void {
      if (doc.documentElement !== undefined && doc.documentElement !== null) {
        doc.documentElement.setAttribute('data-theme', theme);
      }
      if (themeBtn !== null) {
        themeBtn.textContent = theme === 'light' ? '☾ Tối' : '☀ Sáng';
        themeBtn.setAttribute('aria-pressed', theme === 'light' ? 'true' : 'false');
      }
    },
    getViewContainer(): DelegatedEventRoot | null {
      return viewContainer;
    },
    bindRefreshButton(handler: () => void): () => void {
      if (refreshBtn === null) {
        return () => {};
      }
      refreshBtn.addEventListener('click', handler);
      return () => {
        refreshBtn.removeEventListener('click', handler);
      };
    },
    bindThemeToggle(handler: () => void): () => void {
      if (themeBtn === null) {
        return () => {};
      }
      themeBtn.addEventListener('click', handler);
      return () => {
        themeBtn.removeEventListener('click', handler);
      };
    },
  };
}

/**
 * Top-level client application controller coordinating hash navigation, health polling,
 * and active view rendering for the Muse Station Admin Dashboard.
 */
function isUnrefTimer(value: unknown): value is { unref: () => void } {
  return typeof value === 'object' && value !== null && 'unref' in value &&
    typeof value.unref === 'function';
}

/** Admin dashboard application controller. */
export class AdminDashboardApp {
  private readonly apiClient: AdminApiClient;
  private readonly router: HashRouter;
  private readonly shell: DashboardShellAdapter;
  private readonly origin: string;
  private readonly clipboard: ClipboardLike | undefined;
  private readonly downloadAdapter: DownloadAdapter | undefined;
  private readonly themeStorage: ThemeStorageLike | undefined;
  private readonly enableLivePolling: boolean;

  private unsubscribeRouter: (() => void) | null = null;
  private unbindRefresh: (() => void) | null = null;
  private unbindThemeToggle: (() => void) | null = null;
  private unbindViewEvents: (() => void) | null = null;
  private livePollTimer: ReturnType<typeof setInterval> | null = null;
  private livePollInFlight = false;
  private drainPollTimer: ReturnType<typeof setInterval> | null = null;
  private drainPollInFlight = false;
  private viewRenderSeq = 0;
  private currentTheme: DashboardTheme = 'dark';
  private activeTelemetryRange: TelemetryTimeRangeKey = '24h';
  private liveTelemetryEnabled = true;
  private homeState: DashboardHomeViewState | null = null;
  private accountPoolState: AccountPoolPageState | null = null;
  private proxyPageState: ProxyPageState | null = null;
  private testLogPageState: TestLogPageState | null = null;
  private jobsPageState: JobsPageState | null = null;
  private batchPageState: BatchPageState | null = null;
  private vaultPageState: VaultPageState | null = null;
  private intakePageState: IntakePageState | null = null;

  constructor(options: AdminDashboardAppOptions) {
    this.apiClient = options.apiClient ?? new AdminApiClient();
    this.router = new HashRouter(options.routerHost);
    this.shell = options.shellAdapter;
    this.origin =
      options.origin ?? (typeof window !== 'undefined' ? window.location.origin : '');
    this.clipboard = options.clipboard;
    this.downloadAdapter = options.downloadAdapter;
    this.themeStorage =
      options.themeStorage ??
      (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined'
        ? window.localStorage
        : undefined);
    this.enableLivePolling = options.enableLivePolling ?? typeof window !== 'undefined';
  }

  /** Starts the router, binds shell controls, applies persisted theme, and renders the active route. */
  async start(): Promise<void> {
    this.currentTheme = this.readPersistedTheme();
    this.shell.setTheme?.(this.currentTheme);

    this.unsubscribeRouter = this.router.subscribe(() => {
      void this.refreshCurrentView();
    });
    if (this.shell.bindRefreshButton !== undefined) {
      this.unbindRefresh = this.shell.bindRefreshButton(() => {
        void this.refreshCurrentView();
      });
    }
    if (this.shell.bindThemeToggle !== undefined) {
      this.unbindThemeToggle = this.shell.bindThemeToggle(() => {
        this.toggleTheme();
      });
    }

    this.router.start();
    await this.refreshCurrentView();
  }

  /** Detaches router, live timers, and DOM listeners cleanly. */
  stop(): void {
    this.stopLivePolling();
    this.stopDrainPolling();
    this.stopIntakePolling();
    this.clearViewBindings();
    if (this.unsubscribeRouter !== null) {
      this.unsubscribeRouter();
      this.unsubscribeRouter = null;
    }
    if (this.unbindRefresh !== null) {
      this.unbindRefresh();
      this.unbindRefresh = null;
    }
    if (this.unbindThemeToggle !== null) {
      this.unbindThemeToggle();
      this.unbindThemeToggle = null;
    }
    this.router.stop();
  }

  /** Switches between dark and light HUD themes and persists the selection. */
  toggleTheme(): DashboardTheme {
    this.currentTheme = this.currentTheme === 'dark' ? 'light' : 'dark';
    this.persistTheme(this.currentTheme);
    this.shell.setTheme?.(this.currentTheme);
    return this.currentTheme;
  }

  private readPersistedTheme(): DashboardTheme {
    if (this.themeStorage === undefined) {
      return 'dark';
    }
    try {
      const saved = this.themeStorage.getItem(THEME_STORAGE_KEY);
      return saved === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  }

  private persistTheme(theme: DashboardTheme): void {
    if (this.themeStorage === undefined) {
      return;
    }
    try {
      this.themeStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage quota or private-mode errors
    }
  }

  private syncLivePollingTimer(): void {
    const shouldPoll =
      this.enableLivePolling &&
      this.router.getCurrentRoute() === '#/' &&
      this.liveTelemetryEnabled;

    if (!shouldPoll) {
      this.stopLivePolling();
      return;
    }
    if (this.livePollTimer !== null) {
      return;
    }
    this.livePollTimer = setInterval(() => {
      void this.pollLiveTelemetryTick();
    }, LIVE_TELEMETRY_POLL_MS);
  }

  private stopLivePolling(): void {
    if (this.livePollTimer !== null) {
      clearInterval(this.livePollTimer);
      this.livePollTimer = null;
    }
  }

  private async pollLiveTelemetryTick(): Promise<void> {
    if (
      this.livePollInFlight ||
      this.homeState === null ||
      this.router.getCurrentRoute() !== '#/' ||
      this.homeState.restarting === true
    ) {
      return;
    }
    this.livePollInFlight = true;
    try {
      const tzOffsetMinutes = new Date().getTimezoneOffset();
      const [telemetryRes, wireproxyRes] = await Promise.allSettled([
        this.apiClient.getTelemetry({ range: this.activeTelemetryRange, tzOffsetMinutes }),
        this.apiClient.getWireproxyStatus({ probe: false }),
      ]);
      if (this.homeState === null || this.router.getCurrentRoute() !== '#/') {
        return;
      }
      const nextTelemetry =
        telemetryRes.status === 'fulfilled' ? telemetryRes.value : this.homeState.telemetry;
      const nextRoutes =
        wireproxyRes.status === 'fulfilled' && Array.isArray(wireproxyRes.value.routes)
          ? wireproxyRes.value.routes
          : this.homeState.egressRoutes;

      this.homeState = {
        ...this.homeState,
        telemetry: nextTelemetry,
        egressRoutes: nextRoutes,
      };
      this.paintTelemetryRegionOrFull();
    } finally {
      this.livePollInFlight = false;
    }
  }

  private paintTelemetryRegionOrFull(): void {
    if (this.homeState === null) {
      return;
    }
    const regionHtml = renderDashboardTelemetryRegionHtml(this.homeState);
    if (this.shell.setTelemetryRegionHtml?.(regionHtml) === true) {
      return;
    }
    this.paintDashboardHome();
  }

  /** Refreshes station health metadata and re-renders the active hash route. */
  async refreshCurrentView(): Promise<void> {
    const renderSeq = ++this.viewRenderSeq;
    const route = this.router.getCurrentRoute();
    const navItem = this.router.getCurrentNavItem();
    this.shell.setActiveNav(route);
    this.shell.setTopbarTitle(navItem.title, route);

    await this.refreshHealthIndicator();
    if (renderSeq !== this.viewRenderSeq) {
      return;
    }

    if (route === '#/') {
      await this.renderDashboardHome(renderSeq);
      if (renderSeq === this.viewRenderSeq) {
        this.syncLivePollingTimer();
      }
      return;
    }

    this.stopLivePolling();
    this.stopDrainPolling();
    this.stopIntakePolling();

    if (route === '#/accounts') {
      await this.renderAccountPoolPage(renderSeq);
      return;
    }

    if (route === '#/proxies') {
      await this.renderProxyPage(renderSeq);
      return;
    }

    if (route === '#/test-log') {
      await this.renderTestLogPage(renderSeq);
      return;
    }

    if (route === '#/jobs') {
      await this.renderJobsPage(renderSeq);
      return;
    }

    if (route === '#/batch') {
      await this.renderBatchPage(renderSeq);
      return;
    }

    if (route === '#/vault') {
      await this.renderVaultPage(renderSeq);
      return;
    }

    if (route === '#/intake') {
      await this.renderIntakePage(renderSeq);
      return;
    }

    this.clearViewBindings();
    this.shell.setViewHtml(renderRoutePlaceholderHtml(navItem));
  }

  private async refreshHealthIndicator(): Promise<void> {
    try {
      const health = await this.apiClient.getHealth();
      this.shell.setHealthStatus(
        `Đang hoạt động (${health.pool.enabled}/${health.pool.total})`,
        'status-dot--ok',
      );
    } catch {
      this.shell.setHealthStatus('Mất kết nối trạm', 'status-dot--error');
    }
  }

  private async renderDashboardHome(renderSeq: number): Promise<void> {
    const loaded = await loadDashboardHomeData(this.apiClient, {
      range: this.activeTelemetryRange,
    });
    if (renderSeq !== this.viewRenderSeq) {
      return;
    }
    const cdpIndicator = formatCdpIndicator(loaded.dashboard.cdp.status);
    this.shell.setTopbarCdpBadge(cdpIndicator.label, cdpIndicator.badgeClass);

    const isDraining = loaded.restartStatus?.status === 'draining';
    const isRestarting = loaded.restartStatus?.status === 'restarting';
    const drainJobsRemaining = loaded.restartStatus?.jobsRemaining ?? 0;

    this.homeState = {
      baseUrl: computeBaseUrl(this.origin),
      dashboard: loaded.dashboard,
      accounts: loaded.accounts,
      apiKeys: loaded.apiKeys,
      copyFeedback: null,
      newlyCreatedKey: null,
      errorMessage: loaded.errorMessage,
      keyErrorMessage: null,
      telemetry: loaded.telemetry,
      egressRoutes: loaded.egressRoutes,
      activeRange: this.activeTelemetryRange,
      liveEnabled: this.liveTelemetryEnabled,
      syncing: false,
      syncFeedback: null,
      restartConfirmOpen: false,
      restarting: isRestarting,
      draining: isDraining,
      drainJobsRemaining,
      drainCancelling: false,
      restartFeedback:
        isDraining || isRestarting ? (loaded.restartStatus?.message ?? null) : null,
      restartError: null,
    };

    this.paintDashboardHome();
    if (isDraining) {
      this.startDrainPolling();
    } else {
      this.stopDrainPolling();
    }
  }

  private paintDashboardHome(): void {
    if (this.homeState === null) {
      return;
    }

    this.clearViewBindings();
    this.shell.setViewHtml(renderDashboardHomeHtml(this.homeState));

    const container = this.shell.getViewContainer?.() ?? null;
    if (container === null) {
      return;
    }

    this.unbindViewEvents = bindDashboardHomeEvents(container, {
      onCopyBaseUrl: async () => {
        if (this.homeState === null) {
          return;
        }
        const copied = await copyTextToClipboard(this.homeState.baseUrl, this.clipboard);
        this.homeState = {
          ...this.homeState,
          copyFeedback: copied ? 'Đã sao chép' : 'Không thể sao chép tự động',
        };
        this.paintDashboardHome();
      },
      onCopyNewApiKey: async () => {
        if (this.homeState === null || this.homeState.newlyCreatedKey === null) {
          return;
        }
        const copied = await copyTextToClipboard(this.homeState.newlyCreatedKey, this.clipboard);
        this.homeState = {
          ...this.homeState,
          copyFeedback: copied ? 'Đã sao chép API key' : 'Không thể sao chép tự động',
        };
        this.paintDashboardHome();
      },
      onCreateApiKey: async (label: string) => {
        if (this.homeState === null) {
          return;
        }
        try {
          const created = await this.apiClient.createApiKey(label);
          const listed = await this.apiClient.listApiKeys();
          this.homeState = {
            ...this.homeState,
            apiKeys: listed.keys,
            newlyCreatedKey: created.key,
            keyErrorMessage: null,
          };
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'Không thể tạo API key';
          this.homeState = {
            ...this.homeState,
            keyErrorMessage: sanitizeDisplayText(message),
          };
        }
        this.paintDashboardHome();
      },
      onRevokeApiKey: async (keyId: string) => {
        if (this.homeState === null) {
          return;
        }
        try {
          await this.apiClient.revokeApiKey(keyId);
          const listed = await this.apiClient.listApiKeys();
          this.homeState = {
            ...this.homeState,
            apiKeys: listed.keys,
            keyErrorMessage: null,
          };
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'Không thể thu hồi API key';
          this.homeState = {
            ...this.homeState,
            keyErrorMessage: sanitizeDisplayText(message),
          };
        }
        this.paintDashboardHome();
      },
      onSelectTelemetryRange: async (range) => {
        this.activeTelemetryRange = range;
        if (this.homeState === null) {
          return;
        }
        this.homeState = {
          ...this.homeState,
          activeRange: range,
        };
        this.paintTelemetryRegionOrFull();
        try {
          const tzOffsetMinutes = new Date().getTimezoneOffset();
          const telemetry = await this.apiClient.getTelemetry({ range, tzOffsetMinutes });
          if (this.homeState !== null) {
            this.homeState = {
              ...this.homeState,
              telemetry,
              activeRange: range,
            };
            this.paintTelemetryRegionOrFull();
          }
        } catch {
          // Keep last telemetry snapshot if query fails transiently
        }
      },
      onToggleLiveTelemetry: () => {
        this.liveTelemetryEnabled = !this.liveTelemetryEnabled;
        if (this.homeState !== null) {
          this.homeState = {
            ...this.homeState,
            liveEnabled: this.liveTelemetryEnabled,
          };
          this.paintTelemetryRegionOrFull();
        }
        this.syncLivePollingTimer();
      },
      onSyncStation: async () => {
        if (this.homeState === null || this.homeState.syncing === true) {
          return;
        }
        this.homeState = {
          ...this.homeState,
          syncing: true,
          syncFeedback: null,
          restartError: null,
        };
        this.paintTelemetryRegionOrFull();

        const loaded = await loadDashboardHomeData(this.apiClient, {
          range: this.activeTelemetryRange,
          probeRoutes: true,
        });
        const cdpIndicator = formatCdpIndicator(loaded.dashboard.cdp.status);
        this.shell.setTopbarCdpBadge(cdpIndicator.label, cdpIndicator.badgeClass);
        await this.refreshHealthIndicator();

        if (this.homeState !== null) {
          this.homeState = {
            ...this.homeState,
            dashboard: loaded.dashboard,
            accounts: loaded.accounts,
            apiKeys: loaded.apiKeys,
            telemetry: loaded.telemetry,
            egressRoutes: loaded.egressRoutes,
            errorMessage: loaded.errorMessage,
            syncing: false,
            syncFeedback: 'Đã đồng bộ trạng thái tài khoản, wireproxy và tuyến egress.',
          };
          this.paintDashboardHome();
        }
      },
      onRequestRestartStation: () => {
        if (this.homeState === null) {
          return;
        }
        this.homeState = {
          ...this.homeState,
          restartConfirmOpen: true,
          restartError: null,
        };
        this.paintTelemetryRegionOrFull();
      },
      onCancelRestartStation: () => {
        if (this.homeState === null) {
          return;
        }
        this.homeState = {
          ...this.homeState,
          restartConfirmOpen: false,
        };
        this.paintTelemetryRegionOrFull();
      },
      onConfirmRestartStation: async () => {
        if (
          this.homeState === null ||
          this.homeState.restarting === true ||
          this.homeState.draining === true
        ) {
          return;
        }
        this.homeState = {
          ...this.homeState,
          restartConfirmOpen: false,
          restarting: true,
          restartFeedback: 'Đang kiểm tra job và khởi động lại Trạm an toàn...',
          restartError: null,
        };
        this.paintTelemetryRegionOrFull();

        try {
          const res = await this.apiClient.restartStation();
          if (this.homeState === null) {
            return;
          }
          if (res.status === 'draining') {
            const jobsRemaining = res.jobsRemaining ?? 0;
            this.homeState = {
              ...this.homeState,
              restarting: false,
              draining: true,
              drainJobsRemaining: jobsRemaining,
              drainCancelling: false,
              restartFeedback:
                res.message ??
                `Đang chờ ${jobsRemaining} job hoàn tất trước khi restart (từ chối job mới)...`,
              restartError: null,
            };
            this.paintTelemetryRegionOrFull();
            this.startDrainPolling();
            return;
          }

          this.homeState = {
            ...this.homeState,
            restarting: true,
            draining: false,
            drainJobsRemaining: 0,
            restartFeedback: res.message ?? 'Đang khởi động lại Trạm an toàn...',
            restartError: null,
          };
          this.paintTelemetryRegionOrFull();
          await this.waitForStationRecovery();
        } catch (error: unknown) {
          const message =
            error instanceof Error ? error.message : 'Không thể khởi động lại Trạm.';
          if (this.homeState !== null) {
            this.homeState = {
              ...this.homeState,
              restarting: false,
              draining: false,
              drainJobsRemaining: 0,
              restartFeedback: null,
              restartError: sanitizeDisplayText(message),
            };
            this.paintTelemetryRegionOrFull();
          }
        }
      },
      onCancelDrainStation: async () => {
        if (this.homeState === null || this.homeState.draining !== true) {
          return;
        }
        this.homeState = {
          ...this.homeState,
          drainCancelling: true,
          restartError: null,
        };
        this.paintTelemetryRegionOrFull();

        try {
          const res = await this.apiClient.cancelStationRestart();
          this.stopDrainPolling();
          if (this.homeState !== null) {
            this.homeState = {
              ...this.homeState,
              draining: false,
              drainJobsRemaining: 0,
              drainCancelling: false,
              restartFeedback: res.message ?? 'Đã hủy chờ drain; Trạm tiếp tục nhận job mới.',
              restartError: null,
            };
            this.paintTelemetryRegionOrFull();
          }
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'Không thể hủy drain.';
          if (this.homeState !== null) {
            this.homeState = {
              ...this.homeState,
              drainCancelling: false,
              restartError: sanitizeDisplayText(message),
            };
            this.paintTelemetryRegionOrFull();
          }
        }
      },
    });
  }

  private startDrainPolling(): void {
    if (this.drainPollTimer !== null) {
      return;
    }
    this.drainPollTimer = setInterval(() => {
      void this.pollDrainStatusTick();
    }, 1000);
  }

  private stopDrainPolling(): void {
    if (this.drainPollTimer !== null) {
      clearInterval(this.drainPollTimer);
      this.drainPollTimer = null;
    }
  }

  private async pollDrainStatusTick(): Promise<void> {
    if (
      this.drainPollInFlight ||
      this.homeState === null ||
      this.homeState.draining !== true ||
      this.router.getCurrentRoute() !== '#/'
    ) {
      return;
    }
    this.drainPollInFlight = true;
    try {
      const status = await this.apiClient.getRestartStatus();
      if (this.homeState === null || this.router.getCurrentRoute() !== '#/') {
        return;
      }
      if (status.status === 'draining') {
        const jobsRemaining = status.jobsRemaining ?? 0;
        this.homeState = {
          ...this.homeState,
          draining: true,
          drainJobsRemaining: jobsRemaining,
          restartFeedback:
            status.message ??
            `Đang chờ ${jobsRemaining} job hoàn tất trước khi restart (từ chối job mới)...`,
        };
        this.paintTelemetryRegionOrFull();
        return;
      }
      if (status.status === 'restarting') {
        this.stopDrainPolling();
        this.homeState = {
          ...this.homeState,
          draining: false,
          drainJobsRemaining: 0,
          restarting: true,
          restartFeedback: status.message ?? 'Tất cả job đã hoàn tất. Đang khởi động lại Trạm...',
        };
        this.paintTelemetryRegionOrFull();
        void this.waitForStationRecovery();
        return;
      }
      this.stopDrainPolling();
      this.homeState = {
        ...this.homeState,
        draining: false,
        drainJobsRemaining: 0,
        restarting: false,
      };
      this.paintTelemetryRegionOrFull();
    } catch {
      // Connection error while draining usually means Station exited to restart.
      this.stopDrainPolling();
      if (this.homeState !== null) {
        this.homeState = {
          ...this.homeState,
          draining: false,
          drainJobsRemaining: 0,
          restarting: true,
          restartFeedback: 'Đang khởi động lại Trạm an toàn...',
        };
        this.paintTelemetryRegionOrFull();
        void this.waitForStationRecovery();
      }
    } finally {
      this.drainPollInFlight = false;
    }
  }

  private async waitForStationRecovery(): Promise<void> {
    for (let attempt = 0; attempt < 15; attempt += 1) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 800);
      });
      try {
        await this.apiClient.getHealth();
        await this.refreshCurrentView();
        return;
      } catch {
        // Station still restarting; keep polling
      }
    }
    if (this.homeState !== null) {
      this.homeState = {
        ...this.homeState,
        restarting: false,
        restartFeedback: null,
        restartError: 'Trạm chưa phản hồi lại sau khi restart; hãy bấm Làm mới để kiểm tra.',
      };
      this.paintTelemetryRegionOrFull();
    }
  }

  private async renderAccountPoolPage(renderSeq: number): Promise<void> {
    const loaded = await loadAccountPoolPageData(this.apiClient);
    if (renderSeq !== this.viewRenderSeq) {
      return;
    }
    this.accountPoolState = createAccountPoolPageState(loaded);
    this.paintAccountPoolPage();
  }

  private paintAccountPoolPage(): void {
    if (this.accountPoolState === null) {
      return;
    }

    this.clearViewBindings();
    this.shell.setViewHtml(renderAccountPoolPageHtml(this.accountPoolState));

    const container = this.shell.getViewContainer?.() ?? null;
    if (container === null) {
      return;
    }

    this.unbindViewEvents = bindAccountPoolPageEvents(container, {
      onSwitchImportMode: (mode) => {
        if (this.accountPoolState === null) {
          return;
        }
        this.accountPoolState = {
          ...this.accountPoolState,
          importForms: {
            ...this.accountPoolState.importForms,
            activeMode: mode,
          },
        };
        this.paintAccountPoolPage();
      },
      onSubmitCookieFields: async (values) => {
        if (this.accountPoolState === null) {
          return;
        }
        const submittingForms = {
          ...this.accountPoolState.importForms,
          fieldsValues: values,
          fieldsSubmitting: true,
        };
        this.accountPoolState = {
          ...this.accountPoolState,
          importForms: submittingForms,
        };
        const result = await submitCookieFieldsImport(this.apiClient, submittingForms);
        if (this.accountPoolState === null) {
          return;
        }
        this.accountPoolState = {
          ...this.accountPoolState,
          importForms: result.nextState,
        };
        if (result.importedAccount !== null) {
          const refreshed = await this.apiClient.listAccounts();
          if (this.accountPoolState !== null) {
            this.accountPoolState = {
              ...this.accountPoolState,
              accounts: refreshed.accounts,
              poolMeta: refreshed.poolMeta,
            };
          }
          await this.refreshHealthIndicator();
        }
        this.paintAccountPoolPage();
      },
      onSubmitCookieString: async (values) => {
        if (this.accountPoolState === null) {
          return;
        }
        const submittingForms = {
          ...this.accountPoolState.importForms,
          cookieStringValues: values,
          cookieStringSubmitting: true,
        };
        this.accountPoolState = {
          ...this.accountPoolState,
          importForms: submittingForms,
        };
        const result = await submitCookieStringImport(this.apiClient, submittingForms);
        if (this.accountPoolState === null) {
          return;
        }
        this.accountPoolState = {
          ...this.accountPoolState,
          importForms: result.nextState,
        };
        if (result.summary !== null && result.summary.importedCount > 0) {
          const refreshed = await this.apiClient.listAccounts();
          if (this.accountPoolState !== null) {
            this.accountPoolState = {
              ...this.accountPoolState,
              accounts: refreshed.accounts,
              poolMeta: refreshed.poolMeta,
            };
          }
          await this.refreshHealthIndicator();
        }
        this.paintAccountPoolPage();
      },
      onChangeAccountProxy: async (accountId, nextProxyId) => {
        if (this.accountPoolState === null) {
          return;
        }
        this.accountPoolState = await assignAccountProxy(
          this.apiClient,
          this.accountPoolState,
          accountId,
          nextProxyId,
          (nextState) => {
            this.accountPoolState = nextState;
            this.paintAccountPoolPage();
          },
        );
      },
      onToggleAccount: async (accountId) => {
        if (this.accountPoolState === null) {
          return;
        }
        const account = this.accountPoolState.accounts.find((item) => item.id === accountId);
        if (account === undefined) {
          return;
        }
        const pending = new Set(this.accountPoolState.pendingAccountIds);
        pending.add(accountId);
        this.accountPoolState = {
          ...this.accountPoolState,
          pendingAccountIds: pending,
          errorMessage: null,
        };
        this.paintAccountPoolPage();

        try {
          const refreshed = await toggleAccountEnabled(this.apiClient, account);
          if (this.accountPoolState === null) {
            return;
          }
          const cleared = new Set(this.accountPoolState.pendingAccountIds);
          cleared.delete(accountId);
          this.accountPoolState = {
            ...this.accountPoolState,
            accounts: refreshed.accounts,
            poolMeta: refreshed.poolMeta,
            pendingAccountIds: cleared,
          };
          await this.refreshHealthIndicator();
        } catch (error: unknown) {
          if (this.accountPoolState === null) {
            return;
          }
          const cleared = new Set(this.accountPoolState.pendingAccountIds);
          cleared.delete(accountId);
          const message = error instanceof Error ? error.message : 'Không thể đổi trạng thái tài khoản.';
          this.accountPoolState = {
            ...this.accountPoolState,
            pendingAccountIds: cleared,
            errorMessage: sanitizeDisplayText(message),
          };
        }
        this.paintAccountPoolPage();
      },
      onRequestDeleteAccount: (accountId, label) => {
        if (this.accountPoolState === null) {
          return;
        }
        this.accountPoolState = {
          ...this.accountPoolState,
          deleteConfirm: { accountId, label },
        };
        this.paintAccountPoolPage();
      },
      onCancelDeleteAccount: () => {
        if (this.accountPoolState === null) {
          return;
        }
        this.accountPoolState = {
          ...this.accountPoolState,
          deleteConfirm: null,
        };
        this.paintAccountPoolPage();
      },
      onConfirmDeleteAccount: async (accountId) => {
        if (this.accountPoolState === null) {
          return;
        }
        const pending = new Set(this.accountPoolState.pendingAccountIds);
        pending.add(accountId);
        this.accountPoolState = {
          ...this.accountPoolState,
          pendingAccountIds: pending,
          deleteConfirm: null,
          errorMessage: null,
        };
        this.paintAccountPoolPage();

        try {
          const refreshed = await deleteAccountAndRefresh(this.apiClient, accountId);
          if (this.accountPoolState === null) {
            return;
          }
          const cleared = new Set(this.accountPoolState.pendingAccountIds);
          cleared.delete(accountId);
          this.accountPoolState = {
            ...this.accountPoolState,
            accounts: refreshed.accounts,
            poolMeta: refreshed.poolMeta,
            pendingAccountIds: cleared,
          };
          await this.refreshHealthIndicator();
        } catch (error: unknown) {
          if (this.accountPoolState === null) {
            return;
          }
          const cleared = new Set(this.accountPoolState.pendingAccountIds);
          cleared.delete(accountId);
          const message = error instanceof Error ? error.message : 'Không thể xóa tài khoản.';
          this.accountPoolState = {
            ...this.accountPoolState,
            pendingAccountIds: cleared,
            errorMessage: sanitizeDisplayText(message),
          };
        }
        this.paintAccountPoolPage();
      },
      onOpenExportWarning: () => {
        if (this.accountPoolState === null) {
          return;
        }
        this.accountPoolState = {
          ...this.accountPoolState,
          exportWarning: {
            open: true,
            exporting: false,
            feedback: null,
            error: null,
          },
        };
        this.paintAccountPoolPage();
      },
      onCancelExportWarning: () => {
        if (this.accountPoolState === null) {
          return;
        }
        this.accountPoolState = {
          ...this.accountPoolState,
          exportWarning: {
            ...this.accountPoolState.exportWarning,
            open: false,
            exporting: false,
          },
        };
        this.paintAccountPoolPage();
      },
      onConfirmExportPool: async () => {
        if (this.accountPoolState === null) {
          return;
        }
        this.accountPoolState = {
          ...this.accountPoolState,
          exportWarning: {
            open: true,
            exporting: true,
            feedback: null,
            error: null,
          },
        };
        this.paintAccountPoolPage();

        try {
          const result = await exportAccountPoolWithDownload(this.apiClient, this.downloadAdapter);
          if (this.accountPoolState === null) {
            return;
          }
          this.accountPoolState = {
            ...this.accountPoolState,
            exportWarning: {
              open: false,
              exporting: false,
              feedback: `Đã xuất file ${result.filename} thành công.`,
              error: null,
            },
          };
        } catch (error: unknown) {
          if (this.accountPoolState === null) {
            return;
          }
          const message = error instanceof Error ? error.message : 'Không thể xuất Pool JSON.';
          this.accountPoolState = {
            ...this.accountPoolState,
            exportWarning: {
              open: false,
              exporting: false,
              feedback: null,
              error: sanitizeDisplayText(message),
            },
          };
        }
        this.paintAccountPoolPage();
      },
      onImportPoolJsonFile: async (rawJsonText) => {
        if (this.accountPoolState === null) {
          return;
        }
        this.accountPoolState = {
          ...this.accountPoolState,
          poolJsonImport: {
            importing: true,
            summary: null,
            error: null,
          },
        };
        this.paintAccountPoolPage();

        try {
          const summary = await importAccountPoolJsonText(this.apiClient, rawJsonText);
          const refreshed = await this.apiClient.listAccounts();
          if (this.accountPoolState === null) {
            return;
          }
          this.accountPoolState = {
            ...this.accountPoolState,
            accounts: refreshed.accounts,
            poolMeta: refreshed.poolMeta,
            poolJsonImport: {
              importing: false,
              summary,
              error: null,
            },
          };
          await this.refreshHealthIndicator();
        } catch (error: unknown) {
          if (this.accountPoolState === null) {
            return;
          }
          const message = error instanceof Error ? error.message : 'Không thể nhập Pool JSON.';
          this.accountPoolState = {
            ...this.accountPoolState,
            poolJsonImport: {
              importing: false,
              summary: null,
              error: sanitizeDisplayText(message),
            },
          };
        }
        this.paintAccountPoolPage();
      },
      onRunAccountTest: async (accountId, kind) => {
        if (this.accountPoolState === null) {
          return;
        }
        const kindLabel = kind === 'cookie' ? 'Test cookie' : 'Test video';
        this.accountPoolState = {
          ...this.accountPoolState,
          testFeedbackByAccountId: {
            ...this.accountPoolState.testFeedbackByAccountId,
            [accountId]: {
              status: 'running',
              kind,
              message: `Đang chạy ${kindLabel}...`,
            },
          },
        };
        this.paintAccountPoolPage();

        const feedback = await triggerAccountDiagnosticTest(this.apiClient, accountId, kind);
        if (this.accountPoolState === null) {
          return;
        }

        let nextAccounts = this.accountPoolState.accounts;
        let nextPoolMeta = this.accountPoolState.poolMeta;
        if (feedback.status === 'done') {
          try {
            const refreshed = await this.apiClient.listAccounts();
            nextAccounts = refreshed.accounts;
            nextPoolMeta = refreshed.poolMeta;
            await this.refreshHealthIndicator();
          } catch {
            // Keep existing table rows if follow-up refresh fails
          }
        }

        if (this.accountPoolState === null) {
          return;
        }
        this.accountPoolState = {
          ...this.accountPoolState,
          accounts: nextAccounts,
          poolMeta: nextPoolMeta,
          testFeedbackByAccountId: {
            ...this.accountPoolState.testFeedbackByAccountId,
            [accountId]: feedback,
          },
        };
        this.paintAccountPoolPage();
      },
      onReloginAccount: async (accountId) => {
        if (this.accountPoolState === null) {
          return;
        }
        try {
          const enqueued = await this.apiClient.triggerAccountRelogin(accountId);
          if (this.accountPoolState === null) {
            return;
          }
          this.accountPoolState = {
            ...this.accountPoolState,
            reloginJobByAccountId: {
              ...(this.accountPoolState.reloginJobByAccountId ?? {}),
              [accountId]: enqueued.job,
            },
          };
        } catch (error: unknown) {
          if (this.accountPoolState === null) {
            return;
          }
          const message =
            error instanceof Error ? error.message : 'Không thể xếp hàng đăng nhập lại.';
          this.accountPoolState = {
            ...this.accountPoolState,
            errorMessage: sanitizeDisplayText(message),
          };
        }
        this.paintAccountPoolPage();
      },
    });
  }

  private async renderProxyPage(renderSeq: number): Promise<void> {
    const loaded = await loadProxyPageData(this.apiClient);
    if (renderSeq !== this.viewRenderSeq) {
      return;
    }
    this.proxyPageState = createProxyPageState(loaded);
    this.paintProxyPage();
  }

  private paintProxyPage(): void {
    if (this.proxyPageState === null) {
      return;
    }

    this.clearViewBindings();
    this.shell.setViewHtml(renderProxyPageHtml(this.proxyPageState));

    const container = this.shell.getViewContainer?.() ?? null;
    if (container === null) {
      return;
    }

    this.unbindViewEvents = bindProxyPageEvents(container, {
      onSwitchFormMode: (mode) => {
        if (this.proxyPageState === null) {
          return;
        }
        this.proxyPageState = {
          ...this.proxyPageState,
          forms: {
            ...this.proxyPageState.forms,
            activeMode: mode,
          },
        };
        this.paintProxyPage();
      },
      onSubmitSingleProxy: async (values) => {
        if (this.proxyPageState === null) {
          return;
        }
        const submittingForms = {
          ...this.proxyPageState.forms,
          singleValues: values,
          singleSubmitting: true,
        };
        this.proxyPageState = {
          ...this.proxyPageState,
          forms: submittingForms,
        };
        const result = await submitSingleProxyForm(this.apiClient, submittingForms);
        if (this.proxyPageState === null) {
          return;
        }
        this.proxyPageState = {
          ...this.proxyPageState,
          forms: result.nextState,
        };
        if (result.createdProxy !== null) {
          try {
            const refreshed = await this.apiClient.listProxies();
            if (this.proxyPageState !== null) {
              this.proxyPageState = {
                ...this.proxyPageState,
                proxies: refreshed.proxies,
                backendUnavailable: false,
                errorMessage: null,
              };
            }
          } catch {
            if (this.proxyPageState !== null) {
              this.proxyPageState = {
                ...this.proxyPageState,
                proxies: [...this.proxyPageState.proxies, result.createdProxy],
              };
            }
          }
        }
        this.paintProxyPage();
      },
      onSubmitBulkProxies: async (bulkText) => {
        if (this.proxyPageState === null) {
          return;
        }
        const submittingForms = {
          ...this.proxyPageState.forms,
          bulkText,
          bulkSubmitting: true,
        };
        this.proxyPageState = {
          ...this.proxyPageState,
          forms: submittingForms,
        };
        const result = await submitBulkProxyImport(this.apiClient, submittingForms);
        if (this.proxyPageState === null) {
          return;
        }
        this.proxyPageState = {
          ...this.proxyPageState,
          forms: result.nextState,
        };
        if (result.summary !== null && result.summary.importedCount > 0) {
          try {
            const refreshed = await this.apiClient.listProxies();
            if (this.proxyPageState !== null) {
              this.proxyPageState = {
                ...this.proxyPageState,
                proxies: refreshed.proxies,
                backendUnavailable: false,
                errorMessage: null,
              };
            }
          } catch {
            if (this.proxyPageState !== null) {
              this.proxyPageState = {
                ...this.proxyPageState,
                proxies: [...this.proxyPageState.proxies, ...result.summary.proxies],
              };
            }
          }
        }
        this.paintProxyPage();
      },
      onTestSingleProxy: async (proxyId) => {
        if (this.proxyPageState === null) {
          return;
        }
        this.proxyPageState = await testSingleProxy(
          this.apiClient,
          this.proxyPageState,
          proxyId,
          (nextState) => {
            this.proxyPageState = nextState;
            this.paintProxyPage();
          },
        );
      },
      onTestAllProxies: async () => {
        if (this.proxyPageState === null) {
          return;
        }
        this.proxyPageState = await testAllProxiesBatch(
          this.apiClient,
          this.proxyPageState,
          (nextState) => {
            this.proxyPageState = nextState;
            this.paintProxyPage();
          },
        );
      },
      onRequestDeleteProxy: (proxyId, displayName, assignedAccountCount) => {
        if (this.proxyPageState === null) {
          return;
        }
        this.proxyPageState = {
          ...this.proxyPageState,
          deleteConfirm: { proxyId, displayName, assignedAccountCount },
        };
        this.paintProxyPage();
      },
      onCancelDeleteProxy: () => {
        if (this.proxyPageState === null) {
          return;
        }
        this.proxyPageState = {
          ...this.proxyPageState,
          deleteConfirm: null,
        };
        this.paintProxyPage();
      },
      onConfirmDeleteProxy: async (proxyId) => {
        if (this.proxyPageState === null) {
          return;
        }
        const pending = new Set(this.proxyPageState.deletingProxyIds);
        pending.add(proxyId);
        this.proxyPageState = {
          ...this.proxyPageState,
          deletingProxyIds: pending,
          deleteConfirm: null,
          errorMessage: null,
        };
        this.paintProxyPage();

        try {
          const refreshedProxies = await deleteProxyAndRefresh(this.apiClient, proxyId);
          if (this.proxyPageState === null) {
            return;
          }
          const cleared = new Set(this.proxyPageState.deletingProxyIds);
          cleared.delete(proxyId);
          this.proxyPageState = {
            ...this.proxyPageState,
            proxies: refreshedProxies,
            deletingProxyIds: cleared,
          };
        } catch (error: unknown) {
          if (this.proxyPageState === null) {
            return;
          }
          const cleared = new Set(this.proxyPageState.deletingProxyIds);
          cleared.delete(proxyId);
          const message = error instanceof Error ? error.message : 'Không thể xóa proxy.';
          this.proxyPageState = {
            ...this.proxyPageState,
            deletingProxyIds: cleared,
            errorMessage: sanitizeDisplayText(message),
          };
        }
        this.paintProxyPage();
      },
    });
  }

  private async renderTestLogPage(renderSeq: number): Promise<void> {
    const loaded = await loadTestLogPageData(this.apiClient);
    if (renderSeq !== this.viewRenderSeq) {
      return;
    }
    this.testLogPageState = createTestLogPageState(loaded);
    this.paintTestLogPage();
  }

  private paintTestLogPage(): void {
    if (this.testLogPageState === null) {
      return;
    }

    this.clearViewBindings();
    this.shell.setViewHtml(renderTestLogPageHtml(this.testLogPageState));

    const container = this.shell.getViewContainer?.() ?? null;
    if (container === null) {
      return;
    }

    this.unbindViewEvents = bindTestLogPageEvents(container, {
      onChangeFilter: (filter) => {
        if (this.testLogPageState === null) {
          return;
        }
        this.testLogPageState = {
          ...this.testLogPageState,
          activeFilter: filter,
        };
        this.paintTestLogPage();
      },
      onChangeSearch: (query) => {
        if (this.testLogPageState === null) {
          return;
        }
        this.testLogPageState = {
          ...this.testLogPageState,
          searchQuery: query,
        };
        this.paintTestLogPage();
      },
      onClearFilters: () => {
        if (this.testLogPageState === null) {
          return;
        }
        this.testLogPageState = {
          ...this.testLogPageState,
          activeFilter: 'all',
          searchQuery: '',
        };
        this.paintTestLogPage();
      },
      onRefresh: async () => {
        if (this.testLogPageState === null) {
          return;
        }
        this.testLogPageState = await refreshTestLogPage(
          this.apiClient,
          this.testLogPageState,
          (nextState) => {
            this.testLogPageState = nextState;
            this.paintTestLogPage();
          },
        );
      },
    });
  }

  private async renderJobsPage(renderSeq: number): Promise<void> {
    const loaded = await loadJobsPageData(this.apiClient);
    if (renderSeq !== this.viewRenderSeq) {
      return;
    }
    this.jobsPageState = createJobsPageState(loaded);
    this.paintJobsPage();
  }

  private paintJobsPage(): void {
    if (this.jobsPageState === null) {
      return;
    }

    this.clearViewBindings();
    this.shell.setViewHtml(renderJobsPageHtml(this.jobsPageState));

    const container = this.shell.getViewContainer?.() ?? null;
    if (container === null) {
      return;
    }

    this.unbindViewEvents = bindJobsPageEvents(container, {
      onChangeFilter: (filter) => {
        if (this.jobsPageState === null) {
          return;
        }
        this.jobsPageState = {
          ...this.jobsPageState,
          activeFilter: filter,
        };
        this.paintJobsPage();
      },
      onChangeSearch: (query) => {
        if (this.jobsPageState === null) {
          return;
        }
        this.jobsPageState = {
          ...this.jobsPageState,
          searchQuery: query,
        };
        this.paintJobsPage();
      },
      onClearFilters: () => {
        if (this.jobsPageState === null) {
          return;
        }
        this.jobsPageState = {
          ...this.jobsPageState,
          activeFilter: 'all',
          searchQuery: '',
        };
        this.paintJobsPage();
      },
      onRefresh: async () => {
        if (this.jobsPageState === null) {
          return;
        }
        this.jobsPageState = await refreshJobsPage(
          this.apiClient,
          this.jobsPageState,
          (nextState) => {
            this.jobsPageState = nextState;
            this.paintJobsPage();
          },
        );
      },
    });
  }

  private async renderVaultPage(renderSeq: number): Promise<void> {
    const loaded = await loadVaultPageData(this.apiClient);
    if (renderSeq !== this.viewRenderSeq) {
      return;
    }
    this.vaultPageState = createVaultPageState(loaded);
    this.paintVaultPage();
  }

  private paintVaultPage(): void {
    if (this.vaultPageState === null) {
      return;
    }

    this.clearViewBindings();
    this.shell.setViewHtml(renderVaultPageHtml(this.vaultPageState));

    const container = this.shell.getViewContainer?.() ?? null;
    if (container === null) {
      return;
    }

    this.unbindViewEvents = bindVaultPageEvents(container, {
      onSubmitEntry: async (values) => {
        await this.submitVaultEntry(values);
      },
      onEditEntry: (id) => {
        if (this.vaultPageState === null) {
          return;
        }
        this.vaultPageState = startEditVaultEntry(this.vaultPageState, id);
        this.paintVaultPage();
      },
      onCancelEdit: () => {
        if (this.vaultPageState === null) {
          return;
        }
        this.vaultPageState = cancelEditVaultEntry(this.vaultPageState);
        this.paintVaultPage();
      },
      onDeleteEntry: async (id) => {
        await this.deleteVaultEntry(id);
      },
      onRefresh: async () => {
        if (this.vaultPageState === null) {
          return;
        }
        this.vaultPageState = await refreshVaultPage(
          this.apiClient,
          this.vaultPageState,
          (nextState) => {
            this.vaultPageState = nextState;
            this.paintVaultPage();
          },
        );
      },
      onReloginAccount: async (accountId) => {
        if (this.vaultPageState === null) {
          return;
        }
        try {
          const enqueued = await this.apiClient.triggerAccountRelogin(accountId);
          if (this.vaultPageState === null) {
            return;
          }
          this.vaultPageState = {
            ...this.vaultPageState,
            reloginJobByAccountId: {
              ...(this.vaultPageState.reloginJobByAccountId ?? {}),
              [accountId]: enqueued.job,
            },
          };
        } catch (error: unknown) {
          if (this.vaultPageState === null) {
            return;
          }
          const message =
            error instanceof Error ? error.message : 'Không thể xếp hàng đăng nhập lại.';
          this.vaultPageState = {
            ...this.vaultPageState,
            errorMessage: sanitizeDisplayText(message),
          };
        }
        this.paintVaultPage();
      },
    });
  }

  private async submitVaultEntry(values: VaultEntryFormValues): Promise<void> {
    if (this.vaultPageState === null) {
      return;
    }
    const editingId = this.vaultPageState.editingId;
    try {
      if (editingId !== null) {
        await this.apiClient.updateVaultEntry(editingId, {
          label: values.label,
          email: values.email,
          note: values.note,
          ...(values.password.length > 0 ? { password: values.password } : {}),
        });
      } else {
        await this.apiClient.createVaultEntry({
          label: values.label,
          email: values.email,
          note: values.note,
          ...(values.password.length > 0 ? { password: values.password } : {}),
        });
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Không thể lưu tài khoản';
      this.vaultPageState = {
        ...this.vaultPageState,
        formValues: { ...values, password: '' },
        formErrorMessage: sanitizeDisplayText(message),
      };
      this.paintVaultPage();
      return;
    }

    const loaded = await loadVaultPageData(this.apiClient);
    this.vaultPageState = createVaultPageState(loaded);
    this.paintVaultPage();
  }

  private async deleteVaultEntry(id: string): Promise<void> {
    const previousState = this.vaultPageState;
    if (previousState === null) {
      return;
    }
    try {
      await this.apiClient.deleteVaultEntry(id);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Không thể xóa tài khoản';
      this.vaultPageState = {
        ...previousState,
        formErrorMessage: sanitizeDisplayText(message),
      };
      this.paintVaultPage();
      return;
    }

    const loaded = await loadVaultPageData(this.apiClient);
    let nextState = createVaultPageState(loaded);
    if (previousState.editingId !== null && previousState.editingId !== id) {
      nextState = startEditVaultEntry(nextState, previousState.editingId);
    }
    this.vaultPageState = nextState;
    this.paintVaultPage();
  }

  private async renderBatchPage(renderSeq: number): Promise<void> {
    const loaded = await loadBatchPageData(this.apiClient);
    if (renderSeq !== this.viewRenderSeq) {
      return;
    }
    this.batchPageState = createBatchPageState(loaded);
    this.paintBatchPage();
  }

  private batchPollTimer: ReturnType<typeof setInterval> | null = null;

  private async handleBatchEngineControl(action: 'start' | 'pause' | 'stop' | 'retry' | 'merge'): Promise<void> {
    if (this.batchPageState === null) return;
    const st = this.batchPageState;
    try {
      let run;
      if (action === 'start') {
        const topics = st.topicText.split(/\r?\n/).map((t) => t.trim()).filter((t) => t.length > 0);
        const workers = st.workers.filter((w) => w.accountId.length > 0)
          .map((w) => ({ workerId: w.workerId, accountId: w.accountId }));
        if (topics.length === 0 || workers.length === 0) {
          this.batchPageState = { ...st, engineNotice: 'Cần ít nhất 1 chủ đề và 1 worker đã gắn tài khoản.', engineNoticeAction: action };
          this.paintBatchPage();
          return;
        }
        const durationSeconds = Number.parseInt(st.format.duration, 10) || 6;
        run = await this.apiClient.startBatch({
          topics, workers,
          aspectRatio: st.format.aspectRatio,
          durationSeconds,
          language: st.format.language,
        });
      } else if (action === 'merge') {
        const merged = await this.apiClient.mergeBatch();
        if (this.batchPageState !== null) {
          this.batchPageState = { ...this.batchPageState, engineNotice: `Đã ghép ${merged.clips} clip: ${merged.merged}`, engineNoticeAction: action };
          this.paintBatchPage();
        }
        return;
      } else {
        run = await this.apiClient.batchControl(action);
      }
      if (this.batchPageState !== null) {
        this.batchPageState = { ...this.batchPageState, run, engineNotice: null };
        this.paintBatchPage();
      }
      this.startBatchPolling();
    } catch (error: unknown) {
      if (this.batchPageState !== null) {
        const msg = error instanceof Error ? error.message : String(error);
        this.batchPageState = { ...this.batchPageState, engineNotice: `Lỗi batch: ${msg}`, engineNoticeAction: action };
        this.paintBatchPage();
      }
    }
  }

  private startBatchPolling(): void {
    if (this.batchPollTimer !== null) return;
    this.batchPollTimer = setInterval(() => {
      void (async () => {
        if (this.batchPageState === null) return;
        try {
          const run = await this.apiClient.getBatchState();
          if (this.batchPageState === null) return;
          const prev = JSON.stringify(this.batchPageState.run);
          this.batchPageState = { ...this.batchPageState, run };
          if (JSON.stringify(run) !== prev) this.paintBatchPage();
          if (run.status !== 'running' && run.status !== 'paused' && this.batchPollTimer !== null) {
            clearInterval(this.batchPollTimer);
            this.batchPollTimer = null;
          }
        } catch { /* keep polling */ }
      })();
    }, 3000);
    const timer: unknown = this.batchPollTimer;
    if (isUnrefTimer(timer)) timer.unref();
  }

  private paintBatchPage(): void {
    if (this.batchPageState === null) {
      return;
    }

    this.clearViewBindings();
    this.shell.setViewHtml(renderBatchPageHtml(this.batchPageState));

    const container = this.shell.getViewContainer?.() ?? null;
    if (container === null) {
      return;
    }

    this.unbindViewEvents = bindBatchPageEvents(container, {
      onChangeWorkerAccount: (workerId, accountId) => {
        if (this.batchPageState === null) {
          return;
        }
        this.batchPageState = updateWorkerAccountBinding(
          this.batchPageState,
          workerId,
          accountId,
        );
        this.paintBatchPage();
      },
      onChangeTopicText: (topicText) => {
        if (this.batchPageState === null) {
          return;
        }
        this.batchPageState = updateBatchTopicText(this.batchPageState, topicText);
        if (!syncBatchTopicPreviewDom(container, this.batchPageState)) {
          this.paintBatchPage();
        }
      },
      onChangeFormatOption: (field, value) => {
        if (this.batchPageState === null) {
          return;
        }
        this.batchPageState = updateBatchFormatOption(this.batchPageState, field, value);
        this.paintBatchPage();
      },
      onTriggerEngineControl: (action) => {
        void this.handleBatchEngineControl(action);
      },
      onDismissEngineNotice: () => {
        if (this.batchPageState === null) {
          return;
        }
        this.batchPageState = dismissBatchEngineNotice(this.batchPageState);
        this.paintBatchPage();
      },
      onRefreshAccounts: async () => {
        if (this.batchPageState === null) {
          return;
        }
        this.batchPageState = await refreshBatchPageAccounts(
          this.apiClient,
          this.batchPageState,
          (nextState) => {
            this.batchPageState = nextState;
            this.paintBatchPage();
          },
        );
      },
    });
  }

  private intakePollTimer: ReturnType<typeof setInterval> | null = null;

  private stopIntakePolling(): void {
    if (this.intakePollTimer !== null) {
      clearInterval(this.intakePollTimer);
      this.intakePollTimer = null;
    }
  }

  private startIntakePolling(intakeId: string): void {
    if (this.intakePollTimer !== null) {
      return;
    }
    this.intakePollTimer = setInterval(() => {
      void (async () => {
        if (this.intakePageState === null || this.router.getCurrentRoute() !== '#/intake') {
          this.stopIntakePolling();
          return;
        }
        try {
          const loaded = await loadIntakePageData(this.apiClient);
          if (this.intakePageState === null || this.router.getCurrentRoute() !== '#/intake') {
            this.stopIntakePolling();
            return;
          }
          const updated = loaded.intakes.find((item) => item.id === intakeId);
          this.intakePageState = {
            ...createIntakePageState(loaded, this.intakePageState.selectedIntakeId ?? intakeId),
            actionNotice: this.intakePageState.actionNotice,
          };
          this.paintIntakePage();
          if (updated === undefined || updated.status !== 'in_progress') {
            this.stopIntakePolling();
          }
        } catch {
          // Keep polling on transient errors
        }
      })();
    }, 2000);
    const timer: unknown = this.intakePollTimer;
    if (isUnrefTimer(timer)) {
      timer.unref();
    }
  }

  private async renderIntakePage(renderSeq: number): Promise<void> {
    const loaded = await loadIntakePageData(this.apiClient);
    if (renderSeq !== this.viewRenderSeq) {
      return;
    }
    this.intakePageState = createIntakePageState(loaded, this.intakePageState?.selectedIntakeId ?? null);
    this.paintIntakePage();
  }

  private paintIntakePage(): void {
    if (this.intakePageState === null) {
      return;
    }

    this.clearViewBindings();
    this.shell.setViewHtml(renderIntakePageHtml(this.intakePageState));

    const container = this.shell.getViewContainer?.() ?? null;
    if (container === null) {
      return;
    }

    this.unbindViewEvents = bindIntakePageEvents(container, {
      onStartGmailIntake: async (values) => {
        await this.submitGmailIntakeStart(values);
      },
      onRunGmailCreate: async (id, dryRun) => {
        await this.executeGmailCreateRun(id, dryRun);
      },
      onConfirmGmail: async (id, email, password) => {
        await this.confirmGmailCreated(id, email, password);
      },
      onStartIntake: async (values) => {
        await this.submitIntakeStart(values);
      },
      onChangeRoute: (route) => {
        if (this.intakePageState === null) {
          return;
        }
        this.intakePageState = selectIntakeRouteOption(this.intakePageState, route);
        this.paintIntakePage();
      },
      onSelectIntake: (id) => {
        if (this.intakePageState === null) {
          return;
        }
        this.intakePageState = selectActiveIntake(this.intakePageState, id);
        this.paintIntakePage();
      },
      onRunIntake: async (id) => {
        await this.executeIntakeRun(id, 'run');
      },
      onDryRunIntake: async (id) => {
        await this.executeIntakeRun(id, 'dryRun');
      },
      onResumeIntake: async (id) => {
        await this.executeIntakeRun(id, 'resume');
      },
      onAdvanceStep: async (id, step) => {
        await this.advanceIntakeStep(id, step);
      },
      onConfirmName: async (id, name, museNameApplied) => {
        await this.confirmIntakeName(id, name, museNameApplied);
      },
      onDeleteIntake: async (id) => {
        await this.deleteIntakeRecord(id);
      },
      onRefresh: async () => {
        if (this.intakePageState === null) {
          return;
        }
        this.intakePageState = await refreshIntakePage(
          this.apiClient,
          this.intakePageState,
          (nextState) => {
            this.intakePageState = nextState;
            this.paintIntakePage();
          },
        );
      },
    });
  }


  private async submitGmailIntakeStart(
    values: IntakeGmailStartFormValues,
  ): Promise<void> {
    if (this.intakePageState === null) {
      return;
    }
    this.intakePageState = {
      ...this.intakePageState,
      submitting: true,
      formErrorMessage: null,
      actionNotice: null,
    };
    this.paintIntakePage();
    try {
      const started = await this.apiClient.startGmailIntake({
        displayName: values.displayName,
        username: values.username,
        route: values.route,
        ...(values.birthDate.length > 0 ? { birthDate: values.birthDate } : {}),
      });
      const loaded = await loadIntakePageData(this.apiClient);
      this.intakePageState = {
        ...createIntakePageState(loaded, started.intake.id),
        actionNotice:
          `Đã tạo phiên gmail_create ${started.intake.email} (route ${started.intake.route}). ` +
          'Bấm "Mở trang đăng ký Gmail" rồi tự nhập SĐT/mã/mật khẩu/CAPTCHA trên VPS.',
      };
      this.paintIntakePage();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Không thể bắt đầu tạo Gmail';
      if (this.intakePageState === null) {
        return;
      }
      this.intakePageState = {
        ...this.intakePageState,
        submitting: false,
        selectedRoute: values.route,
        formErrorMessage: sanitizeDisplayText(message),
      };
      this.paintIntakePage();
    }
  }

  private async executeGmailCreateRun(id: string, dryRun: boolean): Promise<void> {
    if (this.intakePageState === null) {
      return;
    }
    try {
      const result = await this.apiClient.runGmailCreate(id, { dryRun });
      const loaded = await loadIntakePageData(this.apiClient);
      this.intakePageState = {
        ...createIntakePageState(loaded, result.intake.id),
        actionNotice: dryRun
          ? `Dry-run gmail_create OK: ${result.plan.url} · ${result.plan.profileDirectory} · route ${result.plan.routeLabel} · tz ${result.plan.timezone} (không mở Chrome).`
          : 'Đã mở trang đăng ký Gmail trên VPS — Đại Ka tự nhập SĐT/mã xác thực/mật khẩu/CAPTCHA, xong bấm "Xác nhận Gmail đã tạo".',
      };
      this.paintIntakePage();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Không thể mở trang đăng ký Gmail';
      if (this.intakePageState !== null) {
        this.intakePageState = {
          ...this.intakePageState,
          formErrorMessage: sanitizeDisplayText(message),
        };
        this.paintIntakePage();
      }
    }
  }

  private async confirmGmailCreated(
    id: string,
    email: string,
    password: string,
  ): Promise<void> {
    if (this.intakePageState === null) {
      return;
    }
    try {
      const updated = await this.apiClient.confirmGmailCreated(id, {
        ...(email.trim().length > 0 ? { email: email.trim() } : {}),
        ...(password.length > 0 ? { password } : {}),
      });
      const loaded = await loadIntakePageData(this.apiClient);
      this.intakePageState = {
        ...createIntakePageState(loaded, updated.intake.id),
        actionNotice:
          `Đã xác nhận Gmail ${updated.intake.email}, nạp Vault write-only. ` +
          'Giờ bấm "Chạy nạp nick" để sang bước Muse.',
      };
      this.paintIntakePage();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Không thể xác nhận Gmail';
      if (this.intakePageState !== null) {
        this.intakePageState = {
          ...this.intakePageState,
          formErrorMessage: sanitizeDisplayText(message),
        };
        this.paintIntakePage();
      }
    }
  }

  private async submitIntakeStart(values: IntakeStartFormValues): Promise<void> {
    if (this.intakePageState === null) {
      return;
    }
    this.intakePageState = {
      ...this.intakePageState,
      submitting: true,
      formErrorMessage: null,
      actionNotice: null,
    };
    this.paintIntakePage();

    try {
      const started = await this.apiClient.startIntake({
        email: values.email,
        route: values.route,
        ...(values.password.length > 0 ? { password: values.password } : {}),
      });
      const loaded = await loadIntakePageData(this.apiClient);
      this.intakePageState = {
        ...createIntakePageState(loaded, started.intake.id),
        actionNotice: `Đã khởi tạo phiên ${started.intake.stationLabel} (Vault write-only, route ${started.intake.route}).`,
      };
      this.paintIntakePage();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Không thể bắt đầu nạp nick';
      if (this.intakePageState === null) {
        return;
      }
      this.intakePageState = {
        ...this.intakePageState,
        submitting: false,
        formEmail: values.email,
        selectedRoute: values.route,
        formErrorMessage: sanitizeDisplayText(message),
      };
      this.paintIntakePage();
    }
  }

  private async advanceIntakeStep(id: string, step: number): Promise<void> {
    if (this.intakePageState === null) {
      return;
    }
    try {
      const updated = await this.apiClient.advanceIntake(id, { step });
      const loaded = await loadIntakePageData(this.apiClient);
      this.intakePageState = {
        ...createIntakePageState(loaded, updated.intake.id),
        actionNotice:
          updated.intake.status === 'waiting_user'
            ? `Đã chuyển tới bước 5 (${updated.intake.stationLabel}) — đang chờ Đại Ka xác minh.`
            : `Đã cập nhật tới bước ${updated.intake.currentStep}/7 (${updated.intake.stationLabel}).`,
      };
      this.paintIntakePage();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Không thể chuyển bước';
      if (this.intakePageState !== null) {
        this.intakePageState = {
          ...this.intakePageState,
          errorMessage: sanitizeDisplayText(message),
        };
        this.paintIntakePage();
      }
    }
  }

  private async executeIntakeRun(
    id: string,
    mode: 'run' | 'dryRun' | 'resume',
  ): Promise<void> {
    if (this.intakePageState === null) {
      return;
    }
    try {
      const result =
        mode === 'resume'
          ? await this.apiClient.resumeIntake(id)
          : await this.apiClient.runIntake(id, { dryRun: mode === 'dryRun' });
      const loaded = await loadIntakePageData(this.apiClient);
      let notice: string;
      if (result.dryRun) {
        notice =
          `Dry-run OK: ${result.plan?.profileDirectory ?? 'Profile'} · route ${result.plan?.routeLabel ?? result.intake.route}` +
          (result.plan?.launcherPath ? ` · launcher ${result.plan.launcherPath}` : ' · chrome_profile');
      } else if (result.waitingUser) {
        notice = `Đang chờ Đại Ka thao tác (${result.intake.profileDirectory ?? result.intake.slot}) trước khi tiếp tục.`;
      } else if (result.alreadyCompleted) {
        notice = `Phiên ${result.intake.stationLabel} đã hoàn tất trước đó.`;
      } else {
        notice = `Đã khởi chạy nạp nick ${result.intake.stationLabel} (${result.intake.profileDirectory ?? ''}).`;
      }
      this.intakePageState = {
        ...createIntakePageState(loaded, result.intake.id),
        actionNotice: notice,
      };
      this.paintIntakePage();
      if (result.started) {
        this.startIntakePolling(result.intake.id);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Không thể chạy nạp nick';
      if (this.intakePageState !== null) {
        this.intakePageState = {
          ...this.intakePageState,
          errorMessage: sanitizeDisplayText(message),
        };
        this.paintIntakePage();
      }
    }
  }

  private async confirmIntakeName(
    id: string,
    name: string,
    museNameApplied: boolean,
  ): Promise<void> {
    if (this.intakePageState === null) {
      return;
    }
    try {
      const updated = await this.apiClient.confirmIntakeName(id, {
        name,
        museNameApplied,
      });
      const loaded = await loadIntakePageData(this.apiClient);
      this.intakePageState = {
        ...createIntakePageState(loaded, updated.intake.id),
        actionNotice:
          updated.intake.museNameStatus === 'manual_confirmed'
            ? `Đã duyệt tên "${updated.intake.confirmedName ?? name}" và xác nhận đã đặt trong muse.ai.`
            : `Đã duyệt tên "${updated.intake.confirmedName ?? name}" (${updated.intake.stationLabel}).`,
      };
      this.paintIntakePage();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Không thể duyệt tên';
      if (this.intakePageState !== null) {
        this.intakePageState = {
          ...this.intakePageState,
          errorMessage: sanitizeDisplayText(message),
        };
        this.paintIntakePage();
      }
    }
  }

  private async deleteIntakeRecord(id: string): Promise<void> {
    if (this.intakePageState === null) {
      return;
    }
    try {
      await this.apiClient.deleteIntake(id, true);
      const loaded = await loadIntakePageData(this.apiClient);
      this.intakePageState = {
        ...createIntakePageState(loaded),
        actionNotice: `Đã xóa phiên intake ${id} (và mục vault liên kết nếu có).`,
      };
      this.paintIntakePage();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Không thể xóa phiên intake';
      if (this.intakePageState !== null) {
        this.intakePageState = {
          ...this.intakePageState,
          errorMessage: sanitizeDisplayText(message),
        };
        this.paintIntakePage();
      }
    }
  }

  private clearViewBindings(): void {
    if (this.unbindViewEvents !== null) {
      this.unbindViewEvents();
      this.unbindViewEvents = null;
    }
  }
}

/**
 * Bootstraps the Admin Dashboard inside a real browser window when `#app-view` is present.
 */
export function bootstrapAdminDashboard(): AdminDashboardApp | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null;
  }
  if (document.getElementById('app-view') === null) {
    return null;
  }
  const app = new AdminDashboardApp({
    shellAdapter: createBrowserShellAdapter(document),
    origin: window.location.origin,
  });
  void app.start();
  return app;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      bootstrapAdminDashboard();
    });
  } else {
    bootstrapAdminDashboard();
  }
}
