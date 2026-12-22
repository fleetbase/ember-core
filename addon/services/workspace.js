import Service, { inject as service } from '@ember/service';
import Evented from '@ember/object/evented';
import { tracked } from '@glimmer/tracking';
import { isArray } from '@ember/array';
import { getOwner } from '@ember/application';
import { guidFor } from '@ember/object/internals';
import { debounce, cancel, schedule } from '@ember/runloop';
import { debug } from '@ember/debug';
import { humanizeRouteSegment } from './context-bar';

/**
 * Most tabs one workspace holds. Opening one more closes the oldest unpinned tab.
 *
 * @type {Number}
 */
export const MAX_TABS = 12;

/**
 * `app-cache` key (user and company scoped) the local copy of every workspace was kept
 * under before it moved to its own localStorage entry; read once to migrate, then removed.
 *
 * @type {String}
 */
export const CACHE_KEY = 'workspaces';

/**
 * Prefix of the localStorage entry holding the local copy of every workspace; the user
 * and company follow. Its own entry, so a tab change re-writes a few KB, not the whole
 * shared local-cache object.
 *
 * @type {String}
 */
export const CACHE_STORAGE_PREFIX = 'fleetbase:workspaces:';

/**
 * Milliseconds between the last change and the local cache write. Pending writes are
 * flushed at once when the page is hidden or unloaded.
 *
 * @type {Number}
 */
export const CACHE_WRITE_DELAY = 250;

/**
 * Milliseconds between the last change and the server sync.
 *
 * @type {Number}
 */
export const SYNC_DELAY = 800;

/**
 * Name of the workspace created when a user has none.
 *
 * @type {String}
 */
export const DEFAULT_WORKSPACE_NAME = 'Workspace';

/**
 * Tab statuses; anything else becomes null.
 *
 * @type {String[]}
 */
export const TAB_STATUSES = ['live', 'warn'];

/**
 * Only routes under this one become tabs.
 *
 * @type {String}
 */
export const TRACKED_ROUTE_PREFIX = 'console';

/**
 * The scrolling element whose position a tab saves: the canvas content layer,
 * else the document.
 *
 * @type {String}
 */
export const SCROLL_SELECTOR = '[data-canvas-layer="content"]';

/**
 * Most workspaces one user holds (the server's limit).
 *
 * @type {Number}
 */
export const MAX_WORKSPACES = 24;

/**
 * Most query results kept for going back to a tab (`#installQueryCache`).
 *
 * @type {Number}
 */
export const MAX_KEPT_QUERIES = 48;

const LOCAL_ID_PREFIX = 'local-';

/** A URL's path, without its query or hash. */
function pathOf(url) {
    return typeof url === 'string' ? url.split(/[?#]/)[0] : null;
}

/** The same string for the same query, whatever order its keys came in. */
export function stableKey(value) {
    if (Array.isArray(value)) {
        return `[${value.map(stableKey).join(',')}]`;
    }
    if (value && typeof value === 'object') {
        return `{${Object.keys(value)
            .sort()
            .filter((key) => value[key] !== undefined)
            .map((key) => `${JSON.stringify(key)}:${stableKey(value[key])}`)
            .join(',')}}`;
    }
    return JSON.stringify(value ?? null);
}
const SUBSTATE = /(^|[._-])(loading|error)$/;

function newId(prefix) {
    const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now().toString(36)}-${guidFor({})}`;
    return `${prefix}${random}`;
}

function isLocalId(id) {
    return typeof id === 'string' && id.startsWith(LOCAL_ID_PREFIX);
}

/**
 * Tab status from the client form ('live') or the server form ({ tone: 'live' }).
 */
function normalizeStatus(status) {
    const tone = status && typeof status === 'object' ? status.tone : status;
    return TAB_STATUSES.includes(tone) ? tone : null;
}

/**
 * A tab as the server stores it: status as `{ tone }`, no client-only keys.
 */
export function serializeTabForServer(tab) {
    const { openedAt, status, title, ...rest } = tab.toJSON(); // eslint-disable-line no-unused-vars
    return { ...rest, title: typeof title === 'string' ? title.slice(0, 255) : title, status: status ? { tone: status } : null };
}

/**
 * The body of `PUT workspaces/<id>/tabs` for a workspace: its tabs that have a url (the
 * server requires one) and its active tab, when that is among them.
 */
function tabsBody(ws) {
    const tabs = ws.tabs.filter((tab) => tab.url).map(serializeTabForServer);
    return { tabs, active_tab_id: tabs.some((tab) => tab.id === ws.activeTabId) ? ws.activeTabId : null };
}

/**
 * Narrowest and widest share of the width the main pane of a split may take.
 *
 * @type {{min: Number, max: Number}}
 */
export const SPLIT_RATIO_LIMITS = { min: 0.25, max: 0.75 };

/**
 * The main pane's share of the width when a split opens (C2: 60 / 40).
 *
 * @type {Number}
 */
export const DEFAULT_SPLIT_RATIO = 0.5;

/** Which pane of a split has the focus: the tab's own page or the split page. */
export const SPLIT_FOCUS = ['main', 'split'];

function isPath(url) {
    return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//');
}

function clampRatio(ratio) {
    const value = Number(ratio);
    if (!Number.isFinite(value) || value <= 0) {
        return DEFAULT_SPLIT_RATIO;
    }

    return Math.min(SPLIT_RATIO_LIMITS.max, Math.max(SPLIT_RATIO_LIMITS.min, Math.round(value * 100) / 100));
}

/**
 * A tab's split view (C2): a second page shown beside the tab's own,
 * `{ url, title, ratio, focus }`, or null for anything without a path URL.
 *
 * @param {Object} split
 * @returns {{url: String, title: String|null, ratio: Number, focus: String}|null}
 */
export function normalizeSplit(split) {
    if (!split || typeof split !== 'object' || !isPath(split.url)) {
        return null;
    }

    return {
        url: split.url,
        title: typeof split.title === 'string' && split.title ? split.title : null,
        ratio: clampRatio(split.ratio),
        focus: SPLIT_FOCUS.includes(split.focus) ? split.focus : 'main',
    };
}

/**
 * Where a window sits when snapped (D): halves (side by side or stacked), thirds, two thirds and quarters
 * of the content area. A window with no zone fills it.
 *
 * @type {String[]}
 */
export const WINDOW_ZONES = [
    'left-half',
    'right-half',
    'left-third',
    'center-third',
    'right-third',
    'left-two-thirds',
    'right-two-thirds',
    'top-half',
    'bottom-half',
    'top-left',
    'top-right',
    'bottom-left',
    'bottom-right',
];

/**
 * A tab's window: `{ zone, minimized }`. An unknown zone fills the content area.
 *
 * @param {Object} state
 * @returns {{zone: String|null, minimized: Boolean}}
 */
export function normalizeWindow(state) {
    if (!state || typeof state !== 'object') {
        return { zone: null, minimized: false };
    }

    const window = { zone: WINDOW_ZONES.includes(state.zone) ? state.zone : null, minimized: state.minimized === true };
    // A record popped out into a window of its own (D): it shows the record alone.
    if (state.record === true) {
        window.record = true;
    }
    return window;
}

function normalizeScroll(scroll) {
    if (!scroll || typeof scroll !== 'object') {
        return { top: 0, left: 0 };
    }

    return { top: Number(scroll.top) || 0, left: Number(scroll.left) || 0 };
}

function plainObject(value) {
    return value && typeof value === 'object' && !isArray(value) ? { ...value } : {};
}

/**
 * Params of a route and its parents, root first, as a flat list of models.
 */
function modelsOf(routeInfo) {
    const chain = [];
    for (let info = routeInfo; info; info = info.parent) {
        chain.unshift(info);
    }

    return chain.flatMap((info) => Object.values(info.params ?? {}));
}

function isTrackedRoute(name) {
    return typeof name === 'string' && (name === TRACKED_ROUTE_PREFIX || name.startsWith(`${TRACKED_ROUTE_PREFIX}.`)) && !SUBSTATE.test(name);
}

/**
 * One taskbar tab: a saved location plus what the taskbar shows for it.
 *
 * `title` is live for the active tab once its route has settled (the context
 * bar's last crumb); every other tab shows the title saved when it was left.
 *
 * @class WorkspaceTab
 */
export class WorkspaceTab {
    @tracked url;
    @tracked route;
    @tracked models;
    @tracked query;
    @tracked savedTitle;
    @tracked module;
    @tracked color;
    @tracked badge;
    @tracked status;
    @tracked pinned;
    @tracked parked;
    @tracked scroll;
    @tracked split;
    /** Its window (D): the snap zone and whether it is minimized to the taskbar. */
    @tracked window;

    #service;

    constructor(attrs = {}, service = null) {
        this.#service = service;
        this.id = typeof attrs.id === 'string' && attrs.id ? attrs.id : newId('tab-');
        this.url = attrs.url ?? null;
        this.route = attrs.route ?? null;
        this.models = isArray(attrs.models) ? [...attrs.models] : [];
        this.query = plainObject(attrs.query);
        this.savedTitle = attrs.title ?? (this.route ? humanizeRouteSegment(this.route) : (this.url ?? ''));
        this.module = attrs.module ?? null;
        this.color = attrs.color ?? null;
        this.badge = attrs.badge ?? null;
        this.status = normalizeStatus(attrs.status);
        this.pinned = attrs.pinned === true;
        this.parked = isArray(attrs.parked) ? attrs.parked.filter((panel) => panel && typeof panel.id === 'string') : [];
        this.scroll = normalizeScroll(attrs.scroll);
        this.split = normalizeSplit(attrs.split);
        this.window = normalizeWindow(attrs.window);
        // The server does not keep openedAt; tabs read from it are ordered by position.
        this.openedAt = Number(attrs.openedAt) || Number(attrs.position) || Date.now();
    }

    get title() {
        return this.#service?.liveTitleFor(this) ?? this.savedTitle;
    }

    /** Whether this is its workspace's home tab: first, pinned, never closed (`registerHome`). */
    get isHome() {
        return this.#service?.isHomeTab(this) ?? false;
    }

    /** Focused, its page still on its way. */
    get isLoading() {
        return this.#service?.switchingToId === this.id;
    }

    toJSON() {
        return {
            id: this.id,
            url: this.url,
            route: this.route,
            models: [...this.models],
            query: { ...this.query },
            title: this.title,
            module: this.module,
            color: this.color,
            badge: this.badge,
            status: this.status,
            pinned: this.pinned,
            parked: this.parked.map((panel) => ({ ...panel })),
            scroll: { ...this.scroll },
            split: this.split ? { ...this.split } : null,
            window: { ...this.window },
            openedAt: this.openedAt,
        };
    }
}

/**
 * A named set of tabs.
 *
 * @class Workspace
 */
export class Workspace {
    @tracked id;
    @tracked name;
    @tracked isDefault;
    @tracked tabs;
    @tracked activeTabId;

    constructor({ id, name, isDefault = false, tabs = [], activeTabId = null } = {}, service = null) {
        this.id = id ?? newId(LOCAL_ID_PREFIX);
        this.name = name || DEFAULT_WORKSPACE_NAME;
        this.isDefault = isDefault === true;
        this.tabs = (isArray(tabs) ? tabs : []).filter((tab) => tab && typeof tab === 'object').map((tab, index) => new WorkspaceTab({ position: index + 1, ...tab }, service));
        this.activeTabId = this.tabs.some((tab) => tab.id === activeTabId) ? activeTabId : null;
    }

    get activeTab() {
        return this.tabs.find((tab) => tab.id === this.activeTabId) ?? null;
    }

    toJSON() {
        return {
            id: this.id,
            name: this.name,
            isDefault: this.isDefault,
            activeTabId: this.activeTabId,
            tabs: this.tabs.map((tab) => tab.toJSON()),
        };
    }
}

/**
 * Read one workspace from the server's or the cache's shape.
 */
export function readWorkspace(raw) {
    if (!raw || typeof raw !== 'object') {
        return null;
    }

    const id = raw.uuid ?? raw.public_id ?? raw.id;
    if (!id) {
        return null;
    }

    return {
        id: String(id),
        name: raw.name,
        isDefault: (raw.is_default ?? raw.isDefault) === true || raw.is_default === 1,
        isActive: (raw.is_active ?? raw.isActive) === true || raw.is_active === 1,
        activeTabId: raw.active_tab_id ?? raw.activeTabId ?? null,
        tabs: isArray(raw.tabs) ? raw.tabs : [],
    };
}

/**
 * Read a list of workspaces from `{ workspaces: [] }` or a bare array.
 */
export function readWorkspaceList(response) {
    const list = isArray(response) ? response : response?.workspaces;
    return (isArray(list) ? list : []).map(readWorkspace).filter(Boolean);
}

/**
 * WorkspaceService
 *
 * The canvas shell's taskbar state: named workspaces, each with up to 12 tabs.
 *
 * - The active tab follows the router: every transition under `console`
 *   updates its url, route, models and query. Its title is the context bar's
 *   last crumb. When there is no active tab, the current page becomes one.
 * - Focusing a tab parks the panels open on the tab being left, transitions to
 *   the focused tab's saved URL, then restores its scroll and panels.
 * - Tabs and workspaces live in a server table (`int/v1/workspaces`), with an
 *   `app-cache` copy for instant boot and offline use. Changes are written to
 *   the cache at once and synced to the server after `syncDelay` ms. If the
 *   endpoints can't be reached at boot, the service runs from the cache only.
 *
 * Events (Evented): `tab.opened`, `tab.closed`, `tab.evicted` (tab, workspace),
 * `tab.limit` (workspace), `workspace.switched`, `panel.parked`,
 * `panel.unparked`, `split.opened`, `split.closed`, `window.minimized`,
 * `window.restored`, `window.snapped` (tab), `sync.failed` (error).
 *
 * The console calls `restore()` once the current user is loaded.
 *
 * @class WorkspaceService
 * @extends Service
 */

/**
 * Whether a location shows a record (its route takes a model): a record opened
 * in a tab of its own gets a window beside its list. A `virtual` route's model
 * is the slug of a registered page (`/admin/platform?view=messaging`), not a
 * record, so it fills the area like any page.
 */
function isRecordLocation(location) {
    return location.models.length > 0 && !String(location.route ?? '').endsWith('.virtual');
}

export default class WorkspaceService extends Service.extend(Evented) {
    @service router;
    @service fetch;
    @service appCache;
    @service universe;
    @service consoleLock;
    @service('context-bar') contextBar;

    @tracked _workspaces = [];
    @tracked activeWorkspaceId = null;
    @tracked isRestored = false;
    @tracked routeSettled = true;

    /**
     * The tab whose page is on screen. Focusing a tab makes it active at once
     * (the taskbar follows the click); this one changes once its page has
     * arrived, so a window keeps the title of the page it shows meanwhile.
     *
     * @type {String|null}
     */
    @tracked shownTabId = null;

    /**
     * The tab being gone to: its page is loading. Null once it has arrived, or
     * the transition to it failed.
     *
     * @type {String|null}
     */
    @tracked switchingToId = null;

    /**
     * Whether the server endpoints answered: null until `restore()` has tried.
     *
     * @type {Boolean|null}
     */
    @tracked serverAvailable = null;

    /**
     * Milliseconds to wait after the last change before syncing.
     *
     * @type {Number}
     */
    syncDelay = SYNC_DELAY;

    #listening = false;
    #restoring = null;
    #syncTimer = null;
    #flushing = null;
    #ops = [];
    #dirtyTabs = new Set();
    #activatePending = false;
    #pendingFocus = null;
    #needsAdopt = false;
    #liveOverlays = new Map();
    #splitUrls = [];
    #restorers = new Map();
    #home = null;
    /** Query results by tab, model and query, reused while switching back to a tab (`#installQueryCache`). */
    #queries = new Map();
    #queryCacheInstalled = false;
    #cacheTimer = null;
    #cacheKey = null;
    /**
     * The tabs body the server last confirmed, by workspace id (JSON), and the workspace it
     * had active at restore: a sync that would send the same is skipped.
     */
    #serverTabs = new Map();
    #serverActiveId = null;
    #onPageHide = () => this.flushCache();
    #onVisibilityChange = () => {
        if (document.visibilityState === 'hidden') {
            this.flushCache();
        }
    };

    constructor() {
        super(...arguments);

        if (typeof this.router?.on === 'function') {
            this.router.on('routeWillChange', this, this.#onRouteWillChange);
            this.router.on('routeDidChange', this, this.#onRouteDidChange);
            this.#listening = true;
        }

        if (typeof window !== 'undefined') {
            window.addEventListener('pagehide', this.#onPageHide);
            document.addEventListener('visibilitychange', this.#onVisibilityChange);
        }
    }

    willDestroy() {
        this.flushCache();
        super.willDestroy(...arguments);
        cancel(this.#syncTimer);

        if (typeof window !== 'undefined') {
            window.removeEventListener('pagehide', this.#onPageHide);
            document.removeEventListener('visibilitychange', this.#onVisibilityChange);
        }

        if (this.#listening) {
            this.router.off('routeWillChange', this, this.#onRouteWillChange);
            this.router.off('routeDidChange', this, this.#onRouteDidChange);
            this.#listening = false;
        }
    }

    // ============================================================================
    // Reading
    // ============================================================================

    /**
     * Every workspace: `{ id, name, isDefault, tabs, activeTabId }`.
     *
     * @computed workspaces
     * @returns {Array<Workspace>}
     */
    get workspaces() {
        return this._workspaces;
    }

    /**
     * @computed activeWorkspace
     * @returns {Workspace|null}
     */
    get activeWorkspace() {
        return this._workspaces.find((ws) => ws.id === this.activeWorkspaceId) ?? null;
    }

    /**
     * The active workspace's tabs, in taskbar order.
     *
     * @computed tabs
     * @returns {Array<WorkspaceTab>}
     */
    get tabs() {
        return this.activeWorkspace?.tabs ?? [];
    }

    /**
     * @computed activeTab
     * @returns {WorkspaceTab|null}
     */
    get activeTab() {
        return this.activeWorkspace?.activeTab ?? null;
    }

    /**
     * Find a tab in the active workspace.
     *
     * @method getTab
     * @param {String} id Tab id
     * @returns {WorkspaceTab|null}
     */
    /**
     * The tab whose page is on screen (`shownTabId`), else the active one.
     *
     * @computed shownTab
     * @returns {WorkspaceTab|null}
     */
    get shownTab() {
        return this.tabs.find((tab) => tab.id === this.shownTabId) ?? this.activeTab;
    }

    /**
     * Whether a tab's page is on its way: focused, not yet arrived.
     *
     * @computed isSwitching
     * @returns {Boolean}
     */
    get isSwitching() {
        return this.switchingToId !== null;
    }

    /**
     * The page every workspace keeps as its first tab: pinned, never closed,
     * where closing the last other tab comes back to. An extension registers
     * it at boot, e.g. Fleet-Ops its orders map.
     *
     * @method registerHome
     * @param {String} route The route its URL comes from, e.g. `console.fleet-ops`
     * @param {Object} [options]
     * @param {String} [options.title] Its title until its page names itself
     * @param {String} [options.within] The routes that are its page, e.g. `console.fleet-ops.operations.orders`; defaults to `route`
     * @param {Object} [options.query] Query params its page keeps, e.g. `{ layout: 'map' }`: a page within it with one of them set otherwise (the orders table) is another page
     */
    registerHome(route, { title, within, query } = {}) {
        if (!route) {
            return;
        }
        this.#home = { route, title: title ?? null, within: within ?? route, query: plainObject(query) };
        for (const ws of this._workspaces) {
            this.#ensureHome(ws);
        }
    }

    /**
     * The home tab's URL, e.g. `/fleet-ops`; null without one registered.
     *
     * @computed homeUrl
     * @returns {String|null}
     */
    get homeUrl() {
        if (!this.#home) {
            return null;
        }
        try {
            return this.router.urlFor(this.#home.route) ?? null;
        } catch (_) {
            return null;
        }
    }

    /**
     * Whether `tab` is its workspace's home tab: the first one, pinned, on the home page.
     *
     * @method isHomeTab
     * @param {WorkspaceTab} tab
     * @returns {Boolean}
     */
    isHomeTab(tab) {
        if (!tab || !this.#home) {
            return false;
        }
        const ws = this._workspaces.find((open) => open.tabs.includes(tab));
        return Boolean(ws) && this.#homeOf(ws) === tab;
    }

    /**
     * Whether a route is the home page's: the home route itself, or one within
     * it (`registerHome`'s `within`), e.g. the orders map.
     *
     * @method isHomeRoute
     * @param {String} routeName
     * @returns {Boolean}
     */
    isHomeRoute(routeName) {
        if (!this.#home || typeof routeName !== 'string' || !routeName) {
            return false;
        }
        const { route, within } = this.#home;
        return routeName === route || routeName === within || routeName.startsWith(`${within}.`);
    }

    /**
     * Whether a page is the home page: on its routes (`isHomeRoute`), with none of the
     * query params it keeps (`registerHome`'s `query`) set to anything else.
     *
     * @method isHomeLocation
     * @param {{route: String, query: Object}} location
     * @returns {Boolean}
     */
    isHomeLocation(location) {
        if (!this.isHomeRoute(location?.route)) {
            return false;
        }
        const query = location.query ?? {};
        return Object.entries(this.#home.query ?? {}).every(([key, value]) => query[key] === undefined || query[key] === null || query[key] === '' || String(query[key]) === String(value));
    }

    getTab(id) {
        return this.tabs.find((tab) => tab.id === id) ?? null;
    }

    /**
     * The live title of a tab: the context bar's last crumb while the tab is
     * active and its route has settled, else null. A crumb can name the tab
     * differently from its own label with `tabTitle` (a view crumb "Map" titles
     * its tab "Orders · Map").
     *
     * @method liveTitleFor
     * @param {WorkspaceTab} tab
     * @returns {String|null}
     */
    liveTitleFor(tab) {
        if (!this.routeSettled || this.activeTab !== tab) {
            return null;
        }

        const crumbs = this.contextBar?.crumbs;
        if (!isArray(crumbs) || !crumbs.length) {
            return null;
        }

        const last = crumbs[crumbs.length - 1];
        return last?.tabTitle || last?.label || null;
    }

    // ============================================================================
    // Tabs
    // ============================================================================

    /**
     * Open a tab for a route or URL in the active workspace. A tab already at
     * the same URL is focused instead. When the workspace is full, the oldest
     * unpinned tab closes (`tab.evicted`); when every other tab is pinned,
     * nothing opens (`tab.limit`) and null is returned.
     *
     * @method openTab
     * @param {String} routeOrUrl Route name, or a URL starting with '/'
     * @param {Object} [options]
     * @param {Array} [options.models] Route models
     * @param {Object} [options.query] Query params
     * @param {String} [options.title] Title until the page sets its crumbs
     * @param {Boolean} [options.background] Add without focusing
     * @param {String} [options.leaveAt] A URL for the tab being left to keep instead of the
     *   current one: moving a record sheet into its own tab leaves its list behind
     * @returns {WorkspaceTab|null}
     */
    openTab(routeOrUrl, { models = [], query = {}, title, background = false, leaveAt } = {}) {
        if (this.consoleLock.isLocked) {
            return null;
        }

        const ws = this.#ensureWorkspace();
        const location = this.#locate(routeOrUrl, models, query);
        if (!location) {
            return null;
        }

        // Done before looking for a tab at this URL: the tab being left may be it.
        if (!background && typeof leaveAt === 'string' && ws.activeTab) {
            const left = this.#locate(leaveAt);
            if (left && left.url !== location.url) {
                Object.assign(ws.activeTab, left);
            }
        }

        const existing = ws.tabs.find((tab) => tab.url === location.url);
        if (existing) {
            if (!background) {
                this.focusTab(existing.id);
            }
            return existing;
        }

        const tab = this.#addTab(ws, { ...location, title });
        if (!tab) {
            return null;
        }

        if (background) {
            this.#changed(ws);
        } else {
            this.focusTab(tab.id);
        }

        return tab;
    }

    /**
     * Close a tab. Closing the active tab focuses its right neighbour, else its left.
     *
     * @method closeTab
     * @param {String} id Tab id
     * @returns {Boolean} Whether a tab closed
     */
    closeTab(id) {
        const ws = this.activeWorkspace;
        const index = ws?.tabs.findIndex((tab) => tab.id === id) ?? -1;
        if (index === -1) {
            return false;
        }

        const tab = ws.tabs[index];
        if (this.#homeOf(ws) === tab) {
            return false;
        }

        const wasActive = ws.activeTabId === id;
        ws.tabs = ws.tabs.filter((open) => open !== tab);
        tab.parked.forEach((panel) => this.#liveOverlays.delete(panel.id));
        this.#forgetQueries(tab.id);

        if (wasActive) {
            this.#parkOpenOverlays(null);
            ws.activeTabId = null;
            const neighbour = ws.tabs[index] ?? ws.tabs[index - 1];
            if (neighbour) {
                this.focusTab(neighbour.id);
            }
        }

        this.trigger('tab.closed', tab, ws);
        this.#changed(ws);
        return true;
    }

    /**
     * Focus a tab: park the current tab's panels, go to the tab's saved URL,
     * then restore its scroll and panels.
     *
     * @method focusTab
     * @param {String} id Tab id
     * @returns {WorkspaceTab|null}
     */
    focusTab(id) {
        if (this.consoleLock.isLocked) {
            return null;
        }

        const ws = this.activeWorkspace;
        const tab = ws?.tabs.find((open) => open.id === id);
        if (!tab) {
            return null;
        }

        if (tab.window.minimized) {
            tab.window = { ...tab.window, minimized: false };
            this.trigger('window.restored', tab);
            this.#changed(ws);
        }

        if (ws.activeTabId === id) {
            return tab;
        }

        this.#leaveTab(ws.activeTab);
        ws.activeTabId = id;
        this.#activatePending = true;
        this.#goTo(tab);
        this.#changed(ws);
        return tab;
    }

    /**
     * Move a tab to a new index. Pinned tabs stay ahead of unpinned ones, so the
     * index is clamped to the tab's group.
     *
     * @method moveTab
     * @param {String} id Tab id
     * @param {Number} toIndex Target index
     * @returns {Boolean} Whether the tab moved
     */
    moveTab(id, toIndex) {
        const ws = this.activeWorkspace;
        const tab = ws?.tabs.find((open) => open.id === id);
        if (!tab) {
            return false;
        }

        const home = this.#homeOf(ws);
        if (tab === home) {
            return false;
        }

        const rest = ws.tabs.filter((open) => open !== tab);
        const pinnedCount = rest.filter((open) => open.pinned).length;
        // Nothing goes before the home tab.
        const [min, max] = tab.pinned ? [home ? 1 : 0, pinnedCount] : [pinnedCount, rest.length];
        const index = Math.min(Math.max(Number(toIndex) || 0, min), max);

        rest.splice(index, 0, tab);
        ws.tabs = rest;
        this.#changed(ws);
        return true;
    }

    /**
     * Pin or unpin a tab. Pinned tabs sit at the start and are never evicted.
     *
     * @method pinTab
     * @param {String} id Tab id
     * @param {Boolean} [pinned=true]
     * @returns {Boolean} Whether the tab exists
     */
    pinTab(id, pinned = true) {
        const ws = this.activeWorkspace;
        const tab = ws?.tabs.find((open) => open.id === id);
        if (!tab) {
            return false;
        }

        if (this.#homeOf(ws) === tab) {
            // The home tab stays pinned.
            return true;
        }

        tab.pinned = pinned === true;
        const others = ws.tabs.filter((open) => open !== tab);
        const pinnedCount = others.filter((open) => open.pinned).length;
        others.splice(tab.pinned ? pinnedCount : Math.max(pinnedCount, this.#homeOf(ws) ? 1 : 0), 0, tab);
        ws.tabs = others;
        this.#changed(ws);
        return true;
    }

    /**
     * Update what the taskbar shows for a tab.
     *
     * @method updateTab
     * @param {String} id Tab id
     * @param {Object} changes `{ title, module, color, badge, status }`
     * @returns {WorkspaceTab|null}
     */
    updateTab(id, changes = {}) {
        const tab = this.getTab(id);
        if (!tab) {
            return null;
        }

        if ('title' in changes) tab.savedTitle = changes.title;
        if ('module' in changes) tab.module = changes.module ?? null;
        if ('color' in changes) tab.color = changes.color ?? null;
        if ('badge' in changes) tab.badge = changes.badge ?? null;
        if ('status' in changes) tab.status = normalizeStatus(changes.status);

        this.#changed(this.activeWorkspace);
        return tab;
    }

    /**
     * Focus the tab after the active one, wrapping around.
     *
     * @method focusNext
     * @returns {WorkspaceTab|null}
     */
    focusNext() {
        return this.#focusOffset(1);
    }

    /**
     * Focus the tab before the active one, wrapping around.
     *
     * @method focusPrev
     * @returns {WorkspaceTab|null}
     */
    focusPrev() {
        return this.#focusOffset(-1);
    }

    // ============================================================================
    // Windows (D)
    // ============================================================================

    /**
     * Minimize a tab's window to the taskbar. The page stays where it is, so
     * the map behind it shows; focusing the tab, or going to another page in
     * it, restores the window.
     *
     * @method minimizeTab
     * @param {String} id Tab id
     * @returns {Boolean} Whether the window was minimized
     */
    minimizeTab(id) {
        const tab = this.getTab(id);
        if (!tab || tab.window.minimized) {
            return false;
        }

        tab.window = { ...tab.window, minimized: true };
        this.trigger('window.minimized', tab);
        this.#changed(this.activeWorkspace);
        return true;
    }

    /**
     * Bring a minimized window back and focus its tab.
     *
     * @method restoreTab
     * @param {String} id Tab id
     * @returns {WorkspaceTab|null}
     */
    restoreTab(id) {
        return this.focusTab(id);
    }

    /**
     * Snap a tab's window to a zone of the content area (`WINDOW_ZONES`), or
     * fill the area with null. Snapping also restores a minimized window.
     *
     * @method snapTab
     * @param {String} id Tab id
     * @param {String|null} zone
     * @returns {Object|null} The window, or null without such a tab
     */
    snapTab(id, zone) {
        const tab = this.getTab(id);
        if (!tab) {
            return null;
        }

        const next = normalizeWindow({ ...tab.window, zone, minimized: false });
        if (next.zone !== tab.window.zone || tab.window.minimized) {
            tab.window = next;
            this.trigger('window.snapped', tab);
            this.#changed(this.activeWorkspace);
        }

        return tab.window;
    }

    /**
     * Pop a record out into a window of its own (D): a new tab at the record's
     * page whose window shows the record alone. The tab being left goes back
     * to `leaveAt`, the list the record was opened from.
     *
     * @method openRecordWindow
     * @param {String} url The record's page
     * @param {Object} [options]
     * @param {String} [options.title]
     * @param {String} [options.leaveAt]
     * @param {String} [options.zone='right-third'] Where the window snaps
     * @returns {WorkspaceTab|null}
     */
    openRecordWindow(url, { title, leaveAt, zone = 'right-third' } = {}) {
        const tab = this.openTab(url, { title, leaveAt });
        if (!tab) {
            return null;
        }

        tab.window = normalizeWindow({ zone, record: true });
        this.#changed(this.activeWorkspace);
        return tab;
    }

    /**
     * ↙ Dock a record window back: close it and show the record over its list,
     * in the window on that list if there is one, else where the focus lands.
     *
     * @method dockRecordWindow
     * @param {String} id The record window's tab id
     * @returns {Boolean} Whether it docked
     */
    dockRecordWindow(id) {
        const tab = this.getTab(id);
        if (!tab?.url) {
            return false;
        }

        const url = tab.url;
        const list = this.#listTabOf(
            this.tabs.filter((open) => open !== tab && !open.window.record),
            { route: tab.route, models: tab.models ?? [] }
        );
        this.closeTab(id);
        if (list) {
            this.focusTab(list.id);
        }
        this.router.transitionTo(url);
        return true;
    }

    // ============================================================================
    // Split view (C2)
    // ============================================================================

    /**
     * Show a second page beside the active tab's own: the tab keeps it as
     * `tab.split` until it closes. Opening a split on a tab that has one
     * replaces its page and keeps its ratio. The split page takes the focus.
     *
     * @method openSplit
     * @param {String} url A path, e.g. '/fleet-ops/scheduler'
     * @param {Object} [options]
     * @param {String} [options.title] Title until the page sets its crumbs
     * @param {Number} [options.ratio] The tab's own page's share of the width
     * @returns {Object|null} The split, or null without an active tab or a path
     */
    openSplit(url, { title, ratio } = {}) {
        const tab = this.activeTab;
        if (!tab || !isPath(url) || this.consoleLock.isLocked) {
            return null;
        }
        url = this.splitUrlFor(url);

        tab.split = normalizeSplit({ url, title, ratio: ratio ?? tab.split?.ratio, focus: 'split' });
        this.trigger('split.opened', tab);
        this.#changed(this.activeWorkspace);
        return tab.split;
    }

    /**
     * Let a page say what it opens as in a split pane. A map page draws on the map
     * behind the windows, so a pane can't show it: Fleet-Ops' orders map, say, opens
     * as the orders table instead. `rewrite(url)` returns the URL to open, or nothing
     * to leave it.
     *
     * @method registerSplitUrl
     * @param {Function} rewrite
     * @returns {Function} Unregisters it
     */
    registerSplitUrl(rewrite) {
        if (typeof rewrite !== 'function') {
            return () => {};
        }
        this.#splitUrls.push(rewrite);
        return () => {
            this.#splitUrls = this.#splitUrls.filter((entry) => entry !== rewrite);
        };
    }

    /**
     * The URL a page opens at in a split pane, after every registered rewrite.
     *
     * @method splitUrlFor
     * @param {String} url
     * @returns {String}
     */
    splitUrlFor(url) {
        let result = url;
        for (const rewrite of this.#splitUrls) {
            try {
                const next = rewrite(result);
                if (isPath(next)) {
                    result = next;
                }
            } catch (_) {
                // A rewrite that fails leaves the URL as it was.
            }
        }
        return result;
    }

    /**
     * Close the active tab's split; its own page takes the whole canvas again.
     *
     * @method closeSplit
     * @returns {Boolean} Whether a split closed
     */
    closeSplit() {
        const tab = this.activeTab;
        if (!tab?.split) {
            return false;
        }

        tab.split = null;
        this.trigger('split.closed', tab);
        this.#changed(this.activeWorkspace);
        return true;
    }

    /**
     * Change the active tab's split: `url` and `title` as its page moves,
     * `ratio` as the divider is dragged, `focus` ('main' or 'split').
     * Unknown keys and a URL that is not a path are ignored.
     *
     * @method updateSplit
     * @param {Object} changes `{ url, title, ratio, focus }`
     * @returns {Object|null} The split, or null when the tab has none
     */
    updateSplit(changes = {}) {
        const tab = this.activeTab;
        if (!tab?.split) {
            return null;
        }

        const next = { ...tab.split };
        if (isPath(changes.url)) next.url = changes.url;
        if ('title' in changes) next.title = changes.title;
        if ('ratio' in changes) next.ratio = changes.ratio;
        if ('focus' in changes) next.focus = changes.focus;

        const split = normalizeSplit(next);
        if (JSON.stringify(split) === JSON.stringify(tab.split)) {
            return tab.split;
        }

        tab.split = split;
        this.#changed(this.activeWorkspace);
        return tab.split;
    }

    /**
     * Swap the panes: the split page becomes the tab's own (the router goes
     * there) and the tab's page moves into the split. The focus follows the
     * page it was on.
     *
     * @method swapSplit
     * @returns {Object|null} The split after the swap
     */
    swapSplit() {
        const tab = this.activeTab;
        const split = tab?.split;
        if (!split || !tab.url) {
            return null;
        }

        tab.split = normalizeSplit({
            url: tab.url,
            title: tab.title,
            ratio: split.ratio,
            focus: split.focus === 'split' ? 'main' : 'split',
        });

        this.#changed(this.activeWorkspace);
        this.router.transitionTo(split.url);
        // After the transition starts: leaving the page saves its name as the tab's,
        // and the tab now shows the split's page.
        if (split.title) {
            tab.savedTitle = split.title;
        }
        return tab.split;
    }

    /**
     * Move the split page into a tab of its own and close the split.
     *
     * @method openSplitAsTab
     * @returns {WorkspaceTab|null} The tab, or null when nothing opened
     */
    openSplitAsTab() {
        const split = this.activeTab?.split;
        if (!split) {
            return null;
        }

        this.closeSplit();
        return this.openTab(split.url, { title: split.title ?? undefined });
    }

    // ============================================================================
    // Workspaces
    // ============================================================================

    /**
     * Make a workspace active and go to its active tab. A workspace with no
     * tabs starts with the current page.
     *
     * @method switchWorkspace
     * @param {String} id Workspace id
     * @returns {Workspace|null}
     */
    switchWorkspace(id) {
        const ws = this._workspaces.find((open) => open.id === id);
        if (!ws || this.consoleLock.isLocked) {
            return null;
        }

        if (ws === this.activeWorkspace) {
            return ws;
        }

        this.#leaveTab(this.activeTab);
        this.activeWorkspaceId = ws.id;
        this.#activatePending = true;

        const tab = ws.activeTab ?? ws.tabs[0];
        if (tab) {
            ws.activeTabId = tab.id;
            this.#goTo(tab);
        } else {
            this.#adoptCurrentRoute();
        }

        this.trigger('workspace.switched', ws);
        this.#changed(ws);
        return ws;
    }

    /**
     * Create a workspace. It does not become active. Returns null once the
     * user has `MAX_WORKSPACES`.
     *
     * @method createWorkspace
     * @param {String} name
     * @returns {Workspace|null}
     */
    createWorkspace(name) {
        if (this._workspaces.length >= MAX_WORKSPACES) {
            return null;
        }

        const ws = new Workspace({ name: String(name ?? '').trim() || DEFAULT_WORKSPACE_NAME }, this);
        this._workspaces = [...this._workspaces, ws];
        this.#ops.push({ type: 'create', ws });
        this.#ensureHome(ws);
        this.#changed(null);
        return ws;
    }

    /**
     * Rename a workspace.
     *
     * @method renameWorkspace
     * @param {String} id Workspace id
     * @param {String} name New name; blank names are refused
     * @returns {Boolean} Whether it was renamed
     */
    renameWorkspace(id, name) {
        const ws = this._workspaces.find((open) => open.id === id);
        const trimmed = String(name ?? '').trim();
        if (!ws || !trimmed) {
            return false;
        }

        ws.name = trimmed;
        this.#ops.push({ type: 'rename', ws });
        this.#changed(null);
        return true;
    }

    /**
     * Delete a workspace. The default workspace can't be deleted; deleting the
     * active one switches to the default.
     *
     * @method deleteWorkspace
     * @param {String} id Workspace id
     * @returns {Boolean} Whether it was deleted
     */
    deleteWorkspace(id) {
        const ws = this._workspaces.find((open) => open.id === id);
        if (!ws || ws.isDefault || this._workspaces.length < 2) {
            return false;
        }

        if (ws === this.activeWorkspace) {
            const fallback = this._workspaces.find((open) => open.isDefault) ?? this._workspaces.find((open) => open !== ws);
            this.switchWorkspace(fallback.id);
        }

        this._workspaces = this._workspaces.filter((open) => open !== ws);
        this.#dirtyTabs.delete(ws);
        ws.tabs.forEach((tab) => tab.parked.forEach((panel) => this.#liveOverlays.delete(panel.id)));
        this.#ops.push({ type: 'delete', ws });
        this.#changed(null);
        return true;
    }

    // ============================================================================
    // Parked panels
    // ============================================================================

    /**
     * Register how to rebuild a parked panel after a reload. The function gets
     * the parked descriptor and returns (or resolves to) a resource-context-panel
     * overlay definition. `type` matches `descriptor.restore.type`, else the
     * parked resource's model name.
     *
     * @method registerPanelRestorer
     * @param {String} type
     * @param {Function} restorer `(descriptor) => definition | Promise<definition>`
     */
    registerPanelRestorer(type, restorer) {
        if (typeof type !== 'string' || typeof restorer !== 'function') {
            throw new Error('registerPanelRestorer(type, restorer) needs a string type and a function');
        }

        this.#restorers.set(type, restorer);
    }

    /**
     * Park a resource-context-panel overlay on the active tab: take it out of
     * the overlay stack and list it in the tab's `parked` panels.
     *
     * Descriptor: `{ id, title, size, activeTab, resource: { type, id } | null, restore }`.
     *
     * @method parkPanel
     * @param {Object|String} def Overlay definition, or the id of an open overlay
     * @returns {Object|null} The parked descriptor
     */
    parkPanel(def) {
        return this.#park(def, false);
    }

    /**
     * Bring a parked panel back. A panel parked on another tab of the active
     * workspace focuses that tab first. After a reload the overlay is rebuilt
     * with the restorer registered for it; without one the panel is dropped.
     *
     * @method unparkPanel
     * @param {String} id Panel (overlay) id
     * @returns {Promise<Object|null>} The restored overlay definition
     */
    async unparkPanel(id) {
        const owner = this.tabs.find((tab) => tab.parked.some((panel) => panel.id === id));
        if (!owner || this.consoleLock.isLocked) {
            return null;
        }

        if (owner !== this.activeTab) {
            this.focusTab(owner.id);
        }

        const descriptor = owner.parked.find((panel) => panel.id === id);
        owner.parked = owner.parked.filter((panel) => panel !== descriptor);
        this.#changed(this.activeWorkspace);

        const overlay = await this.#reopen(descriptor);
        if (overlay) {
            this.trigger('panel.unparked', descriptor, overlay);
        }
        return overlay;
    }

    // ============================================================================
    // Boot and persistence
    // ============================================================================

    /**
     * Load workspaces: the cache first (instant), then the server. Safe to call
     * more than once; later calls return the first call's promise.
     *
     * When the cache holds changes the server never got (offline, or the
     * endpoints were missing), the cache wins and is pushed to the server.
     * Otherwise the server wins. Any failure of the first request leaves the
     * service on the cache only.
     *
     * @method restore
     * @returns {Promise<void>}
     */
    restore() {
        if (!this.#restoring) {
            this.#restoring = this.#restore();
        }
        return this.#restoring;
    }

    /**
     * Ask the server again, e.g. after coming back online.
     *
     * @method reload
     * @returns {Promise<void>}
     */
    reload() {
        this.#restoring = this.#restore();
        return this.#restoring;
    }

    /**
     * Send pending changes to the server now.
     *
     * @method flush
     * @returns {Promise<void>}
     */
    flush() {
        cancel(this.#syncTimer);
        this.#syncTimer = null;

        if (this.serverAvailable !== true) {
            return Promise.resolve();
        }

        if (!this.#flushing) {
            this.#flushing = this.#sync().finally(() => {
                this.#flushing = null;
            });
        }

        return this.#flushing;
    }

    // ============================================================================
    // Internals: router
    // ============================================================================

    #onRouteWillChange(transition) {
        if (!transition?.queryParamsOnly) {
            // The tab is leaving its page, not being switched to: it keeps that page's
            // name while the next is on its way, not a title from its route.
            const tab = this.activeTab;
            const live = tab && this.switchingToId === null ? this.liveTitleFor(tab) : null;
            if (live) {
                tab.savedTitle = live;
            }
            this.routeSettled = false;
        }
    }

    #onRouteDidChange() {
        this.routeSettled = true;

        // Locked, the console is one page at a time: the tabs keep the pages they had
        // for when it opens again, and none becomes the page the lock sent them to.
        if (this.consoleLock.isLocked) {
            this.#pendingFocus = null;
            this.switchingToId = null;
            this.#needsAdopt = true;
            return;
        }

        if (!this.isRestored || !isTrackedRoute(this.router.currentRouteName)) {
            return;
        }

        const ws = this.#ensureWorkspace();
        const tab = ws.activeTab;
        if (!tab || this.#needsAdopt) {
            this.#adoptCurrentRoute();
            return;
        }

        const location = this.#currentLocation();

        // The home tab stays on the home page: a page reached from it (another view, a
        // link) opens in a tab of its own, and the home page itself reached from another
        // tab (not a record on it, which may have a window of its own) goes back to the
        // home tab, each tab keeping the page it had.
        const home = this.#homeOf(ws);
        const leavesHome = home === tab && !this.isHomeLocation(location);
        const comesHome = Boolean(home) && home !== tab && this.#pendingFocus !== tab && !location.models.length && this.isHomeLocation(location);
        if (leavesHome || comesHome) {
            this.#pendingFocus = null;
            this.#adoptCurrentRoute({ except: tab, home: comesHome ? home : null });
            return;
        }

        if (tab.window.minimized && location.route !== tab.route) {
            tab.window = { ...tab.window, minimized: false };
            this.trigger('window.restored', tab);
        }

        if (tab.window.record && !location.models.length) {
            tab.window = normalizeWindow({ ...tab.window, record: false });
        }

        Object.assign(tab, location);
        Object.assign(tab, this.#moduleFor(tab.route, tab));

        if (this.#pendingFocus === tab) {
            this.#pendingFocus = null;
            this.#arrive(tab);
        }

        this.#changed(ws);
    }

    #currentLocation() {
        const info = this.router.currentRoute;
        return {
            url: this.router.currentURL,
            route: this.router.currentRouteName,
            models: modelsOf(info),
            query: plainObject(info?.queryParams),
        };
    }

    /**
     * Make the current page the active tab: an existing tab at this URL, else a
     * new one. Runs at boot (the loaded URL may be a deep link, so it must not
     * overwrite the saved active tab) and whenever there is no active tab.
     *
     * A record's link (board I) opens where the record lives, without a second
     * window for it: a window that has it popped out beside its list is
     * focused, its own window back on the list (7); else the window on its
     * list is restored and shows it over the list (2); else a new window opens
     * where that list's window was last snapped, or on the left half (3).
     */
    #adoptCurrentRoute({ except = null, home = null } = {}) {
        // Restored while locked: the page is taken in once the console is open again.
        if (this.consoleLock.isLocked) {
            this.#needsAdopt = true;
            return null;
        }

        if (!isTrackedRoute(this.router.currentRouteName)) {
            return null;
        }

        const ws = this.#ensureWorkspace();
        const location = this.#currentLocation();
        // Back to the home page from another tab: the home tab shows it.
        if (home) {
            return this.#adoptTab(ws, home, () => Object.assign(home, location, this.#moduleFor(location.route, home)));
        }

        const tabs = except ? ws.tabs.filter((open) => open !== except) : ws.tabs;
        let tab = tabs.find((open) => open.url === location.url);
        if (tab) {
            return this.#adoptTab(ws, tab, () => {});
        }

        if (!tab) {
            const poppedOut = tabs.find((open) => open.split?.url === location.url && open.url);
            if (poppedOut) {
                return this.#adoptTab(ws, poppedOut, () => this.router.transitionTo(poppedOut.url));
            }

            const list = this.#listTabOf(tabs, location);
            if (list) {
                return this.#adoptTab(ws, list, () => Object.assign(list, location, this.#moduleFor(location.route, list)));
            }
        }

        if (!tab) {
            // Read before the window is added, which would otherwise be its own list.
            const isRecord = isRecordLocation(location);
            const zone = isRecord ? this.#lastZoneOf(location) : null;
            tab = this.#addTab(ws, location);
            if (!tab) {
                return null;
            }

            if (isRecord) {
                tab.window = normalizeWindow({ zone: zone === undefined ? 'left-half' : zone });
            }
        }

        if (ws.activeTabId !== tab.id) {
            ws.activeTabId = tab.id;
            this.#activatePending = true;
        }

        this.#needsAdopt = false;
        this.#arrive(tab);
        this.#changed(ws);
        return tab;
    }

    /** Focus `tab` for the page that was opened, restored if minimized, and `show` the page there. */
    #adoptTab(ws, tab, show) {
        if (tab.window.minimized) {
            tab.window = { ...tab.window, minimized: false };
            this.trigger('window.restored', tab);
        }

        show();
        if (ws.activeTabId !== tab.id) {
            ws.activeTabId = tab.id;
            this.#activatePending = true;
        }

        this.#needsAdopt = false;
        this.#arrive(tab);
        this.#changed(ws);
        return tab;
    }

    /**
     * The tab on the list a record's page belongs to: the one whose route the
     * record's route is under, as `…drivers.index.details.index` is under
     * `…drivers.index.index`, or a window on another record of that list. The
     * nearest such list wins. Only for a record (a page with models).
     */
    #listTabOf(tabs, location) {
        if (!location.models.length || !location.route) {
            return null;
        }

        // Leaf `index` routes say nothing of where a page sits: `drivers.index.index` is the list.
        const base = (route) => String(route ?? '').replace(/(\.index)+$/, '');
        const record = base(location.route);
        let best = null;
        let bestLength = 0;
        for (const open of tabs) {
            const list = base(open.route);
            if (list && (record === list || record.startsWith(`${list}.`)) && list.length > bestLength) {
                best = open;
                bestLength = list.length;
            }
        }
        return best;
    }

    /**
     * Where a window on this record's list was last snapped, in any workspace:
     * its zone, null when it filled the area, undefined when there is none.
     */
    #lastZoneOf(location) {
        const tabs = this.workspaces.flatMap((workspace) => workspace.tabs ?? []);
        const list = this.#listTabOf(tabs, location);
        return list ? (list.window?.zone ?? null) : undefined;
    }

    #locate(routeOrUrl, models, query) {
        if (typeof routeOrUrl !== 'string' || !routeOrUrl) {
            return null;
        }

        if (routeOrUrl.startsWith('/')) {
            let info = null;
            try {
                info = this.router.recognize(routeOrUrl);
            } catch (_) {
                info = null;
            }

            return { url: routeOrUrl, route: info?.name ?? null, models: info ? modelsOf(info) : [], query: plainObject(info?.queryParams) };
        }

        const list = isArray(models) ? models : [models];
        let url;
        try {
            url = this.router.urlFor(routeOrUrl, ...list, { queryParams: plainObject(query) });
        } catch (_) {
            return null;
        }

        return { url, route: routeOrUrl, models: list.map((model) => model?.id ?? model), query: plainObject(query) };
    }

    #moduleFor(route, fallback = {}) {
        let best = null;
        for (const item of this.universe?.headerMenuItems ?? []) {
            if (!item?.route || item._isShortcut) continue;
            const matches = route === item.route || (typeof route === 'string' && route.startsWith(`${item.route}.`));
            if (matches && (!best || item.route.length > best.route.length)) {
                best = item;
            }
        }

        return best ? { module: best.title ?? null, color: best.color ?? null } : { module: fallback.module ?? null, color: fallback.color ?? null };
    }

    // ============================================================================
    // Internals: the home tab
    // ============================================================================

    /** `ws`'s home tab: its first tab, when pinned and on the home page. */
    #homeOf(ws) {
        const first = ws?.tabs[0];
        if (!this.#home || !first?.pinned) {
            return null;
        }
        const url = this.homeUrl;
        const within = this.#home.within;
        const onHome = (url && pathOf(first.url) === url) || first.route === within || String(first.route ?? '').startsWith(`${within}.`);
        return onHome ? first : null;
    }

    /**
     * Keep `ws`'s home tab first and pinned: a tab already on the home page
     * becomes it, else one is added. Marks `ws` for sync when it changed it.
     */
    #ensureHome(ws) {
        if (!ws || !this.#home || this.#homeOf(ws)) {
            return;
        }

        const url = this.homeUrl;
        if (!url) {
            return;
        }

        const within = this.#home.within;
        let home = ws.tabs.find((tab) => pathOf(tab.url) === url || tab.route === within || String(tab.route ?? '').startsWith(`${within}.`));
        if (!home) {
            home = new WorkspaceTab({ url, route: this.#home.route, title: this.#home.title, ...this.#moduleFor(this.#home.route) }, this);
            this.trigger('tab.opened', home, ws);
        }

        home.pinned = true;
        ws.tabs = [home, ...ws.tabs.filter((tab) => tab !== home)];
        this.#dirtyTabs.add(ws);
    }

    // ============================================================================
    // Internals: data a tab loaded
    // ============================================================================

    /**
     * Going back to a tab shows what it loaded at once and refreshes it behind:
     * while a tab's page is on its way (`switchingToId`), a `store.query` its
     * route asks again with the same query gets the records it got last time,
     * which then update in place. Any other query, or the same one asked
     * outside a tab switch (a filter, a refresh), goes to the server as before.
     * Every query's result is kept, by tab, for that tab's next visit.
     */
    #installQueryCache() {
        if (this.#queryCacheInstalled) {
            return;
        }
        const store = getOwner(this)?.lookup('service:store');
        if (!store || typeof store.query !== 'function') {
            return;
        }
        this.#queryCacheInstalled = true;

        const query = store.query;
        const workspace = this;
        store.query = function (modelName, params, options) {
            return workspace.#query(this, query, modelName, params, options);
        };
    }

    #query(store, query, modelName, params, options) {
        const tabId = this.activeWorkspace?.activeTabId ?? null;
        const key = tabId ? `${tabId}\u0000${modelName}\u0000${stableKey(params)}` : null;
        const kept = key && this.switchingToId === tabId ? this.#queries.get(key) : null;
        if (kept && !kept.isDestroyed && !kept.isDestroying) {
            kept.update?.()?.catch?.(() => {});
            return Promise.resolve(kept);
        }

        const result = query.call(store, modelName, params, options);
        if (key) {
            Promise.resolve(result)
                .then((records) => this.#keepQuery(key, records))
                .catch(() => {});
        }
        return result;
    }

    #keepQuery(key, records) {
        if (!records || typeof records !== 'object') {
            return;
        }
        this.#queries.delete(key);
        this.#queries.set(key, records);
        // The oldest go first past the limit.
        while (this.#queries.size > MAX_KEPT_QUERIES) {
            this.#queries.delete(this.#queries.keys().next().value);
        }
    }

    #forgetQueries(tabId) {
        const prefix = `${tabId}\u0000`;
        for (const key of [...this.#queries.keys()]) {
            if (key.startsWith(prefix)) {
                this.#queries.delete(key);
            }
        }
    }

    // ============================================================================
    // Internals: tabs
    // ============================================================================

    #ensureWorkspace() {
        let ws = this.activeWorkspace;
        if (ws) {
            return ws;
        }

        ws = this._workspaces.find((open) => open.isDefault) ?? this._workspaces[0];
        if (!ws) {
            ws = new Workspace({ name: DEFAULT_WORKSPACE_NAME, isDefault: true }, this);
            this._workspaces = [...this._workspaces, ws];
            this.#ops.push({ type: 'create', ws });
            this.#ensureHome(ws);
        }

        this.activeWorkspaceId = ws.id;
        this.#activatePending = true;
        return ws;
    }

    #addTab(ws, { url, route, models, query, title }) {
        const tab = new WorkspaceTab({ url, route, models, query, title, ...this.#moduleFor(route) }, this);

        if (ws.tabs.length >= MAX_TABS) {
            const evictable = ws.tabs.filter((open) => !open.pinned && open.id !== ws.activeTabId).sort((a, b) => a.openedAt - b.openedAt)[0];
            if (!evictable) {
                this.trigger('tab.limit', ws);
                return null;
            }

            ws.tabs = ws.tabs.filter((open) => open !== evictable);
            evictable.parked.forEach((panel) => this.#liveOverlays.delete(panel.id));
            this.#forgetQueries(evictable.id);
            this.trigger('tab.evicted', evictable, ws);
        }

        ws.tabs = [...ws.tabs, tab];
        this.trigger('tab.opened', tab, ws);
        return tab;
    }

    #focusOffset(offset) {
        const tabs = this.tabs;
        if (!tabs.length) {
            return null;
        }

        const index = tabs.findIndex((tab) => tab.id === this.activeWorkspace.activeTabId);
        const next = tabs[(Math.max(index, 0) + offset + tabs.length) % tabs.length];
        return this.focusTab(next.id);
    }

    /**
     * Save what a tab needs to come back: its title, scroll and open panels.
     */
    #leaveTab(tab) {
        if (!tab) {
            return;
        }

        tab.savedTitle = tab.title;
        tab.scroll = this.#readScroll();
        this.#parkOpenOverlays(tab);
    }

    #goTo(tab) {
        if (!tab.url || tab.url === this.router.currentURL) {
            this.#pendingFocus = null;
            this.#arrive(tab);
            return;
        }

        this.#pendingFocus = tab;
        this.switchingToId = tab.id;
        const failed = () => {
            // The page on screen stays: so does its title.
            if (this.switchingToId === tab.id) {
                this.switchingToId = null;
            }
        };
        try {
            const transition = this.router.transitionTo(tab.url);
            transition?.catch?.(failed);
        } catch (_) {
            this.#pendingFocus = null;
            failed();
        }
    }

    /**
     * Restore a tab's scroll and its auto-parked panels once its page has rendered.
     */
    #arrive(tab) {
        this.shownTabId = tab.id;
        if (this.switchingToId !== null) {
            this.switchingToId = null;
        }

        const scroll = { ...tab.scroll };
        const panels = tab.parked.filter((panel) => panel.auto);
        if (panels.length) {
            tab.parked = tab.parked.filter((panel) => !panel.auto);
        }

        schedule('afterRender', this, () => {
            if (this.isDestroying || this.isDestroyed) {
                return;
            }

            this.#writeScroll(scroll);
            panels.reduce((chain, panel) => chain.then(() => this.#reopen(panel)), Promise.resolve());
        });
    }

    get #scrollElement() {
        return document.querySelector(SCROLL_SELECTOR) ?? document.scrollingElement;
    }

    #readScroll() {
        const element = this.#scrollElement;
        return { top: element.scrollTop, left: element.scrollLeft };
    }

    #writeScroll({ top, left }) {
        const element = this.#scrollElement;
        element.scrollTop = top;
        element.scrollLeft = left;
    }

    // ============================================================================
    // Internals: panels
    // ============================================================================

    get #panels() {
        return getOwner(this).lookup('service:resource-context-panel') ?? null;
    }

    /**
     * Park every overlay open right now, so it comes back with the tab. With no
     * tab, the overlays are just closed.
     */
    #parkOpenOverlays(tab) {
        const panels = this.#panels;
        const open = isArray(panels?.overlays) ? [...panels.overlays] : [];

        for (const overlay of open) {
            if (tab) {
                this.#park(overlay, true, tab);
            } else {
                panels.close?.(overlay.id);
            }
        }
    }

    #park(def, auto, tab = this.activeTab) {
        const panels = this.#panels;
        const overlay = typeof def === 'string' ? (panels?.getById?.(def) ?? null) : def;
        if (!overlay || typeof overlay !== 'object' || !overlay.id || !tab) {
            return null;
        }

        const activeTab = panels?.getActiveTab?.(overlay.id) ?? null;
        if (panels?.isOpen?.(overlay.id)) {
            panels.park(overlay.id);
        }

        const descriptor = this.#describe(overlay, activeTab, auto);
        this.#liveOverlays.set(overlay.id, overlay);
        tab.parked = [...tab.parked.filter((panel) => panel.id !== overlay.id), descriptor];

        this.trigger('panel.parked', descriptor, tab);
        this.#changed(this.activeWorkspace);
        return descriptor;
    }

    #describe(overlay, activeTab, auto) {
        const resource = overlay.resource ?? overlay.model;
        const type = resource?.constructor?.modelName ?? resource?._internalModel?.modelName ?? null;
        const descriptor = {
            id: overlay.id,
            title: overlay.title ?? overlay.name ?? resource?.name ?? resource?.public_id ?? null,
            size: overlay.size ?? null,
            activeTab,
            resource: type && resource?.id ? { type, id: String(resource.id) } : null,
            restore: overlay.restore && typeof overlay.restore === 'object' ? { ...overlay.restore } : null,
        };

        // A record sheet that is a page of its own (a details route) parks as its URL.
        if (typeof overlay.url === 'string' && overlay.url.startsWith('/')) {
            descriptor.url = overlay.url;
        }

        if (auto) {
            descriptor.auto = true;
        }

        return descriptor;
    }

    async #reopen(descriptor) {
        const panels = this.#panels;

        // A parked page comes back by going to its URL.
        if (descriptor.url && !panels?.isParked?.(descriptor.id)) {
            this.#liveOverlays.delete(descriptor.id);
            try {
                const transition = this.router.transitionTo(descriptor.url);
                transition?.catch?.(() => {});
            } catch (_) {
                return null;
            }
            return descriptor;
        }

        if (!panels) {
            return null;
        }

        if (panels.isParked?.(descriptor.id)) {
            this.#liveOverlays.delete(descriptor.id);
            return panels.unpark(descriptor.id);
        }

        let overlay = this.#liveOverlays.get(descriptor.id) ?? null;
        if (!overlay) {
            const restorer = this.#restorers.get(descriptor.restore?.type) ?? this.#restorers.get(descriptor.resource?.type);
            try {
                overlay = restorer ? await restorer(descriptor) : null;
            } catch (_) {
                overlay = null;
            }
        }

        this.#liveOverlays.delete(descriptor.id);
        if (!overlay) {
            return null;
        }

        if (!overlay.id) {
            overlay.id = descriptor.id;
        }

        if (descriptor.activeTab && !overlay.initialTab) {
            overlay.initialTab = descriptor.activeTab;
        }

        panels.open(overlay);
        return overlay;
    }

    // ============================================================================
    // Internals: persistence
    // ============================================================================

    #changed(ws) {
        if (ws) {
            this.#dirtyTabs.add(ws);
        }

        this.#writeCache();

        if (this.serverAvailable === true) {
            this.#syncTimer = debounce(this, this.flush, this.syncDelay);
        }
    }

    #hasPending() {
        return this.#ops.length > 0 || this.#dirtyTabs.size > 0 || this.#activatePending;
    }

    /**
     * Writes a pending local cache change now instead of after `CACHE_WRITE_DELAY`.
     *
     * @method flushCache
     */
    flushCache() {
        if (!this.#cacheKey) {
            return;
        }

        cancel(this.#cacheTimer);
        this.#cacheTimer = null;
        this.#persistCache();
    }

    /**
     * The localStorage entry for the signed-in user and company.
     */
    #storageKey() {
        return `${CACHE_STORAGE_PREFIX}${this.appCache.cachePrefix.replace(/:$/, '')}`;
    }

    /**
     * Schedules a write of the local copy. Changes come in bursts (a tab switch alone
     * touches focus, scroll, panels and the URL), so they coalesce into one write.
     */
    #writeCache() {
        const key = this.#storageKey();
        if (this.#cacheKey && this.#cacheKey !== key) {
            // Signed-in user or company changed with a write pending: finish it first.
            this.flushCache();
        }

        this.#cacheKey = key;
        this.#cacheTimer = debounce(this, this.#persistCache, CACHE_WRITE_DELAY);
    }

    #persistCache() {
        const key = this.#cacheKey;
        this.#cacheKey = null;
        this.#cacheTimer = null;
        if (!key) {
            return;
        }

        try {
            window.localStorage.setItem(
                key,
                JSON.stringify({
                    activeWorkspaceId: this.activeWorkspaceId,
                    dirty: this.#hasPending(),
                    workspaces: this._workspaces.map((ws) => ws.toJSON()),
                })
            );
        } catch (error) {
            // Storage full or unavailable: the server copy still syncs.
            debug(`[workspace] Could not write the local workspace cache: ${error.message}`);
        }
    }

    #readCache() {
        let cached;
        try {
            const key = this.#storageKey();
            const stored = window.localStorage.getItem(key);
            cached = stored ? JSON.parse(stored) : this.#migrateCache(key);
        } catch (_) {
            cached = null;
        }

        if (!cached || !isArray(cached.workspaces)) {
            return null;
        }

        return { activeWorkspaceId: cached.activeWorkspaceId ?? null, dirty: cached.dirty === true, workspaces: cached.workspaces.map(readWorkspace).filter(Boolean) };
    }

    /**
     * Moves a copy kept in the shared app-cache (before the workspace cache had its own
     * entry) into the workspace entry, and removes it there.
     */
    #migrateCache(key) {
        const legacy = this.appCache.get(CACHE_KEY);
        if (!legacy) {
            return null;
        }

        try {
            window.localStorage.setItem(key, JSON.stringify(legacy));
        } catch (error) {
            debug(`[workspace] Could not migrate the local workspace cache: ${error.message}`);
        }

        try {
            this.appCache.set(CACHE_KEY, undefined);
        } catch (_) {
            // Nothing to do: the stale copy is ignored from now on.
        }

        return legacy;
    }

    #apply(list, activeWorkspaceId) {
        this._workspaces = list.map((raw) => new Workspace(raw, this));
        this._workspaces.forEach((ws) => this.#ensureHome(ws));

        const active = this._workspaces.find((ws) => ws.id === activeWorkspaceId) ?? this._workspaces.find((ws) => ws.isDefault) ?? this._workspaces[0];
        this.activeWorkspaceId = active?.id ?? null;
    }

    #resetPending() {
        cancel(this.#syncTimer);
        this.#syncTimer = null;
        this.#ops = [];
        this.#dirtyTabs = new Set();
        this.#activatePending = false;
    }

    async #restore() {
        this.#installQueryCache();
        const cached = this.#readCache();
        if (cached && !this.isRestored) {
            this.#apply(cached.workspaces, cached.activeWorkspaceId);
        }

        this.isRestored = true;
        this.#needsAdopt = true;
        this.#adoptCurrentRoute();

        let serverList;
        try {
            serverList = readWorkspaceList(await this.fetch.get('workspaces', {}, { rawError: true }));
        } catch (_) {
            this.serverAvailable = false;
            this.#writeCache();
            return;
        }

        this.serverAvailable = true;

        const serverActive = serverList.find((ws) => ws.isActive);
        this.#rememberServerState(serverList, serverActive?.id ?? null);

        const localWins = cached?.dirty === true || (serverList.length === 0 && this._workspaces.length > 0);
        if (localWins) {
            await this.#pushAll(serverList);
            return;
        }

        this.#resetPending();
        this.#apply(serverList, serverActive?.id ?? this.activeWorkspaceId);
        this.#needsAdopt = true;
        this.#adoptCurrentRoute();
        this.#writeCache();
        if (this.#hasPending()) {
            this.#syncTimer = debounce(this, this.flush, this.syncDelay);
        }
    }

    /**
     * Make the server match local state: create, rename, replace tabs, delete
     * the workspaces it has that we don't, and activate ours.
     */
    async #pushAll(serverList) {
        this.#resetPending();

        const serverIds = new Set(serverList.map((ws) => ws.id));
        const serverDefault = serverList.find((ws) => ws.isDefault);

        for (const ws of this._workspaces) {
            if (!serverIds.has(ws.id)) {
                if (ws.isDefault && serverDefault && !this._workspaces.some((open) => open.id === serverDefault.id)) {
                    this.#remap(ws, serverDefault.id);
                    this.#ops.push({ type: 'rename', ws });
                } else {
                    this.#ops.push({ type: 'create', ws });
                }
            } else if (serverList.find((remote) => remote.id === ws.id).name !== ws.name) {
                this.#ops.push({ type: 'rename', ws });
            }

            this.#dirtyTabs.add(ws);
        }

        const localIds = new Set(this._workspaces.map((ws) => ws.id));
        for (const remote of serverList) {
            if (!localIds.has(remote.id) && !remote.isDefault) {
                this.#ops.push({ type: 'delete', ws: { id: remote.id } });
            }
        }

        this.#activatePending = true;
        this.#writeCache();
        await this.flush();
    }

    /**
     * Notes what the server holds, as the bodies a sync would send for it, so restoring
     * it (and adopting the page it already shows) syncs nothing back.
     */
    #rememberServerState(serverList, activeId) {
        this.#serverTabs = new Map(serverList.map((raw) => [raw.id, JSON.stringify(tabsBody(new Workspace(raw, this)))]));
        this.#serverActiveId = activeId;
    }

    #remap(ws, id) {
        if (this.activeWorkspaceId === ws.id) {
            this.activeWorkspaceId = id;
        }
        ws.id = id;
    }

    async #sync() {
        try {
            while (this.#ops.length) {
                const op = this.#ops[0];
                await this.#runOp(op);
                this.#ops.shift();
            }

            for (const ws of [...this.#dirtyTabs]) {
                this.#dirtyTabs.delete(ws);
                if (!this._workspaces.includes(ws) || isLocalId(ws.id)) {
                    continue;
                }

                const body = tabsBody(ws);
                const json = JSON.stringify(body);
                if (this.#serverTabs.get(ws.id) === json) {
                    // The server already has exactly this (a reload that only re-adopted the page).
                    continue;
                }

                try {
                    await this.fetch.put(`workspaces/${ws.id}/tabs`, body, { rawError: true });
                    this.#serverTabs.set(ws.id, json);
                } catch (error) {
                    this.#dirtyTabs.add(ws);
                    throw error;
                }
            }

            const active = this.activeWorkspace;
            if (this.#activatePending && active && !isLocalId(active.id)) {
                this.#activatePending = false;
                if (active.id !== this.#serverActiveId) {
                    await this.fetch.patch(`workspaces/${active.id}/activate`, {}, { rawError: true });
                }
            }
        } catch (error) {
            this.trigger('sync.failed', error);
        } finally {
            // Only the first sync after a restore can know which workspace the server has
            // active: another device may activate another one later.
            this.#serverActiveId = null;
            this.#writeCache();
        }
    }

    async #runOp({ type, ws }) {
        if (type === 'create') {
            if (!this._workspaces.includes(ws)) {
                return;
            }

            const response = await this.fetch.post('workspaces', { name: ws.name, is_default: ws.isDefault }, { rawError: true });
            const created = readWorkspace(response?.workspace ?? response);
            if (created) {
                this.#remap(ws, created.id);
                this.#dirtyTabs.add(ws);
            }
            return;
        }

        if (isLocalId(ws.id)) {
            return;
        }

        if (type === 'rename') {
            if (this._workspaces.includes(ws)) {
                await this.fetch.patch(`workspaces/${ws.id}`, { name: ws.name }, { rawError: true });
            }
            return;
        }

        await this.fetch.delete(`workspaces/${ws.id}`, {}, { rawError: true });
    }
}
