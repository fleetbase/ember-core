import { module, test } from 'qunit';
import { setupTest } from 'dummy/tests/helpers';
import Service from '@ember/service';
import Evented from '@ember/object/evented';
import { tracked } from '@glimmer/tracking';
import { settled } from '@ember/test-helpers';
import { run } from '@ember/runloop';
import {
    MAX_TABS,
    CACHE_KEY,
    CACHE_STORAGE_PREFIX,
    CACHE_WRITE_DELAY,
    SYNC_DELAY,
    DEFAULT_WORKSPACE_NAME,
    TAB_STATUSES,
    TRACKED_ROUTE_PREFIX,
    SCROLL_SELECTOR,
    MAX_WORKSPACES,
    serializeTabForServer,
    WorkspaceTab,
    Workspace,
    readWorkspace,
    readWorkspaceList,
    normalizeSplit,
    DEFAULT_SPLIT_RATIO,
    SPLIT_RATIO_LIMITS,
    SPLIT_FOCUS,
    WINDOW_ZONES,
    normalizeWindow,
    MAX_KEPT_QUERIES,
    stableKey,
} from '@fleetbase/ember-core/services/workspace';
import { consoleLockState } from '@fleetbase/ember-core/services/console-lock';

/**
 * The workspace service keeps taskbar tabs in named workspaces. Tests drive a
 * stub router (fire `visit()` to simulate a transition), a stub fetch service
 * that records calls, an in-memory app cache (where the local copy used to live,
 * read once to migrate) and a stub overlay stack. The local copy itself is the
 * `fleetbase:workspaces:<user>:<company>` localStorage entry (`STORAGE_KEY`).
 */

const STORAGE_KEY = 'fleetbase:workspaces:user-1:company-1';

/** Makes localStorage reads and writes throw until the returned function is called. */
function breakStorage({ reads = true, writes = true } = {}) {
    const { getItem, setItem } = Storage.prototype;
    if (reads) {
        Storage.prototype.getItem = function () {
            throw new Error('storage');
        };
    }
    if (writes) {
        Storage.prototype.setItem = function () {
            throw new Error('quota');
        };
    }
    return () => {
        Storage.prototype.getItem = getItem;
        Storage.prototype.setItem = setItem;
    };
}

function routeInfo(name, params = {}, queryParams = {}) {
    const parts = name.split('.');
    let parent = null;
    parts.forEach((_, index) => {
        const partial = parts.slice(0, index + 1).join('.');
        parent = { name: partial, params: index === parts.length - 1 ? params : {}, queryParams, parent };
    });
    return parent;
}

function urlFor(route, models = [], query = {}) {
    const qs = Object.keys(query).length ? `?${new URLSearchParams(query)}` : '';
    return `/${route.replace(/^console\.?/, '').replace(/\./g, '/')}${models.length ? `/${models.join('/')}` : ''}${qs}`;
}

class RouterStub extends Service.extend(Evented) {
    currentRouteName = null;
    currentURL = null;
    currentRoute = null;
    transitions = [];
    routes = {};
    failNextTransition = false;
    rejectNextTransition = false;
    recognizeNull = false;

    transitionTo(url) {
        this.transitions.push(url);
        if (this.failNextTransition) {
            this.failNextTransition = false;
            throw new Error('aborted');
        }
        if (this.rejectNextTransition) {
            this.rejectNextTransition = false;
            return Promise.reject(new Error('TransitionAborted'));
        }
        const target = this.routes[url];
        if (target) {
            this.go(target.name, url, target.params, target.query);
        }
        return { catch() {} };
    }

    urlFor(route, ...args) {
        if (route === 'console.broken') {
            throw new Error('no such route');
        }
        const options = args[args.length - 1]?.queryParams ? args.pop() : { queryParams: {} };
        return urlFor(
            route,
            args.map((model) => model?.id ?? model),
            options.queryParams
        );
    }

    recognize(url) {
        if (this.recognizeNull) {
            return null;
        }
        const target = this.routes[url];
        if (!target) {
            throw new Error('unrecognized');
        }
        return routeInfo(target.name, target.params, target.query);
    }

    go(name, url, params = {}, query = {}, transition = {}) {
        this.trigger('routeWillChange', transition);
        this.currentRouteName = name;
        this.currentURL = url;
        this.currentRoute = routeInfo(name, params, query);
        this.trigger('routeDidChange', transition);
    }
}

class FetchStub extends Service {
    calls = [];
    getResponse = { workspaces: [] };
    getError = null;
    failMethods = new Set();
    nextId = 1;

    #record(method, path, data) {
        this.calls.push([method, path, data]);
        if (this.failMethods.has(method)) {
            return Promise.reject(new Error(`${method} failed`));
        }
        return null;
    }

    get(path, query, options) {
        this.#record('get', path, options);
        return this.getError ? Promise.reject(this.getError) : Promise.resolve(this.getResponse);
    }

    post(path, data) {
        return this.#record('post', path, data) ?? Promise.resolve({ workspace: { uuid: `srv-${this.nextId++}`, name: data.name } });
    }

    put(path, data) {
        return this.#record('put', path, data) ?? Promise.resolve({});
    }

    patch(path, data) {
        return this.#record('patch', path, data) ?? Promise.resolve({});
    }

    delete(path, data) {
        return this.#record('delete', path, data) ?? Promise.resolve({});
    }

    of(method) {
        return this.calls.filter(([m]) => m === method);
    }
}

class AppCacheStub extends Service {
    store = new Map();
    throwOnGet = false;
    throwOnSet = false;
    cachePrefix = 'user-1:company-1:';

    get(key, fallback = null) {
        if (this.throwOnGet) throw new Error('storage');
        return this.store.has(key) ? JSON.parse(this.store.get(key)) : fallback;
    }

    set(key, value) {
        if (this.throwOnSet) throw new Error('quota');
        if (value === undefined) {
            this.store.delete(key);
        } else {
            this.store.set(key, JSON.stringify(value));
        }
        return this;
    }
}

class ContextBarStub extends Service {
    @tracked crumbs = [];
}

class UniverseStub extends Service {
    headerMenuItems = [
        { route: 'console.fleet-ops', title: 'Fleet-Ops', color: 'blue' },
        { route: 'console.fleet-ops.operations.orders', title: 'Orders', color: 'green' },
        { route: 'console.fleet-ops.scheduler', title: 'Scheduler', _isShortcut: true },
        { route: 'console.storefront' },
        { title: 'No route' },
        null,
    ];
}

class PanelsStub extends Service {
    @tracked overlays = [];
    @tracked parked = [];
    activeTabs = {};
    opened = [];
    closed = [];

    open(def) {
        this.opened.push(def);
        if (def.initialTab) this.activeTabs[def.id] = def.initialTab;
        this.overlays = [...this.overlays, def];
        return def.id;
    }
    close(id) {
        this.closed.push(id);
        this.overlays = this.overlays.filter((o) => o.id !== id);
    }
    park(id) {
        const overlay = this.getById(id);
        this.overlays = this.overlays.filter((o) => o !== overlay);
        this.parked = [...this.parked, overlay];
        return overlay;
    }
    unpark(id) {
        const overlay = this.parked.find((o) => o.id === id);
        this.parked = this.parked.filter((o) => o !== overlay);
        this.overlays = [...this.overlays, overlay];
        return overlay;
    }
    isOpen(id) {
        return this.overlays.some((o) => o.id === id);
    }
    isParked(id) {
        return this.parked.some((o) => o.id === id);
    }
    getById(id) {
        return this.overlays.find((o) => o.id === id) ?? null;
    }
    getActiveTab(id) {
        return this.activeTabs[id] ?? null;
    }
}

/** A store whose queries the server answers with fresh arrays, counted; a kept one refreshes with `update()`. */
class StoreStub extends Service {
    asked = [];
    answer = undefined;
    error = null;

    query(modelName, params) {
        this.asked.push([modelName, params]);
        if (this.error) {
            return Promise.reject(this.error);
        }
        if (this.answer !== undefined) {
            return Promise.resolve(this.answer);
        }
        const records = { modelName, params, updates: 0, isDestroyed: false, isDestroying: false };
        records.update = () => {
            records.updates++;
            return Promise.resolve(records);
        };
        return Promise.resolve(records);
    }
}

function serverWorkspace(id, name, tabs = [], extra = {}) {
    return { uuid: id, name, is_default: false, is_active: false, active_tab_id: tabs[0]?.id ?? null, tabs, ...extra };
}

function tabJSON(id, url, extra = {}) {
    return { id, url, route: 'console.fleet-ops', title: id, ...extra };
}

module('Unit | Service | workspace', function (hooks) {
    setupTest(hooks);

    hooks.beforeEach(function () {
        this.owner.register('service:router', RouterStub);
        this.owner.register('service:fetch', FetchStub);
        this.owner.register('service:app-cache', AppCacheStub);
        this.owner.register('service:context-bar', ContextBarStub);
        this.owner.register('service:universe', UniverseStub);
        this.owner.register('service:resource-context-panel', PanelsStub);
        this.owner.register('service:store', StoreStub);
        this.store = this.owner.lookup('service:store');

        this.router = this.owner.lookup('service:router');
        this.fetch = this.owner.lookup('service:fetch');
        this.cache = this.owner.lookup('service:app-cache');
        this.contextBar = this.owner.lookup('service:context-bar');
        this.panels = this.owner.lookup('service:resource-context-panel');

        this.router.routes = {
            '/fleet-ops': { name: 'console.fleet-ops.index' },
            '/fleet-ops/operations/orders': { name: 'console.fleet-ops.operations.orders.index' },
            '/fleet-ops/operations/orders/o1': { name: 'console.fleet-ops.operations.orders.view', params: { public_id: 'o1' } },
            '/fleet-ops/management/drivers?status=active': { name: 'console.fleet-ops.management.drivers', query: { status: 'active' } },
            '/iam': { name: 'console.iam.index' },
            '/storefront': { name: 'console.storefront.index' },
        };

        this.go = (url) => {
            const target = this.router.routes[url];
            this.router.go(target.name, url, target.params, target.query);
        };

        // Start on a console page.
        this.router.currentRouteName = 'console.fleet-ops.index';
        this.router.currentURL = '/fleet-ops';
        this.router.currentRoute = routeInfo('console.fleet-ops.index');

        this.boot = async () => {
            this.service = this.owner.lookup('service:workspace');
            this.service.syncDelay = 5;
            await this.service.restore();
            await settled();
            return this.service;
        };

        window.localStorage.removeItem(STORAGE_KEY);

        /** Seeds the local copy, as a previous session left it. */
        this.seed = (value) => window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));

        /** The local copy, with any coalesced write still pending written first. */
        this.cached = () => {
            this.owner.lookup('service:workspace').flushCache();
            const stored = window.localStorage.getItem(STORAGE_KEY);
            return stored ? JSON.parse(stored) : null;
        };
    });

    hooks.afterEach(function () {
        window.localStorage.removeItem(STORAGE_KEY);
    });

    test('exports', function (assert) {
        assert.strictEqual(MAX_TABS, 12);
        assert.strictEqual(CACHE_KEY, 'workspaces');
        assert.strictEqual(CACHE_STORAGE_PREFIX, 'fleetbase:workspaces:');
        assert.strictEqual(CACHE_WRITE_DELAY, 250);
        assert.strictEqual(SYNC_DELAY, 800);
        assert.strictEqual(DEFAULT_WORKSPACE_NAME, 'Workspace');
        assert.strictEqual(MAX_WORKSPACES, 24);
        assert.deepEqual(TAB_STATUSES, ['live', 'warn']);
        assert.strictEqual(TRACKED_ROUTE_PREFIX, 'console');
        assert.strictEqual(SCROLL_SELECTOR, '[data-canvas-layer="content"]');
    });

    module('models', function () {
        test('WorkspaceTab normalizes its attributes', function (assert) {
            const tab = new WorkspaceTab({
                url: '/x',
                route: 'console.order-configs',
                status: 'bogus',
                parked: [{ id: 'p' }, null, { nope: 1 }],
                scroll: { top: '40', left: 'x' },
                query: [1],
            });
            assert.ok(tab.id.startsWith('tab-'));
            assert.strictEqual(tab.title, 'Order Configs', 'title falls back to the humanized route');
            assert.strictEqual(tab.status, null);
            assert.deepEqual(tab.parked, [{ id: 'p' }]);
            assert.deepEqual(tab.scroll, { top: 40, left: 0 });
            assert.deepEqual(tab.query, {});
            assert.false(tab.pinned);
            assert.ok(tab.openedAt > 0);

            assert.strictEqual(new WorkspaceTab({ url: '/only-url' }).title, '/only-url');
            assert.strictEqual(new WorkspaceTab().title, '');
            assert.deepEqual(new WorkspaceTab({ scroll: 'x' }).scroll, { top: 0, left: 0 });

            const json = new WorkspaceTab({
                id: 't1',
                url: '/a',
                route: 'console.a',
                models: ['m'],
                query: { q: 1 },
                title: 'A',
                status: 'live',
                pinned: true,
                badge: 3,
                openedAt: 5,
            }).toJSON();
            assert.deepEqual(json, {
                id: 't1',
                url: '/a',
                route: 'console.a',
                models: ['m'],
                query: { q: 1 },
                title: 'A',
                module: null,
                color: null,
                badge: 3,
                status: 'live',
                pinned: true,
                parked: [],
                scroll: { top: 0, left: 0 },
                split: null,
                window: { zone: null, minimized: false },
                openedAt: 5,
            });
        });

        test('status accepts the server form, and tabs serialize for the server', function (assert) {
            assert.strictEqual(new WorkspaceTab({ status: { tone: 'warn', text: 'Late' } }).status, 'warn');
            assert.strictEqual(new WorkspaceTab({ status: { tone: 'nope' } }).status, null);

            const tab = new WorkspaceTab({ id: 't', url: '/a', title: 'x'.repeat(300), status: 'live', openedAt: 9 });
            const wire = serializeTabForServer(tab);
            assert.deepEqual(wire.status, { tone: 'live' });
            assert.strictEqual(wire.title.length, 255);
            assert.notOk('openedAt' in wire);
            assert.strictEqual(serializeTabForServer(new WorkspaceTab({ url: '/b' })).status, null);

            const untitled = new WorkspaceTab({ url: '/c' });
            untitled.savedTitle = null;
            assert.strictEqual(serializeTabForServer(untitled).title, null);
        });

        test('tabs read without openedAt are ordered by position', function (assert) {
            const ws = new Workspace({ tabs: [{ id: 'a' }, { id: 'b', openedAt: 50 }, { id: 'c' }] });
            assert.deepEqual(
                ws.tabs.map((tab) => tab.openedAt),
                [1, 50, 3]
            );
        });

        test('Workspace builds tabs and drops an unknown active tab', function (assert) {
            const ws = new Workspace({ tabs: [{ id: 'a' }, null], activeTabId: 'zzz' });
            assert.ok(ws.id.startsWith('local-'));
            assert.strictEqual(ws.name, DEFAULT_WORKSPACE_NAME);
            assert.false(ws.isDefault);
            assert.strictEqual(ws.tabs.length, 1);
            assert.strictEqual(ws.activeTab, null);

            const other = new Workspace({ id: 'w', name: 'Ops', isDefault: true, tabs: 'nope' });
            assert.deepEqual(other.toJSON(), { id: 'w', name: 'Ops', isDefault: true, activeTabId: null, tabs: [] });
            assert.strictEqual(new Workspace().tabs.length, 0);
        });

        test('readWorkspace accepts server and cache shapes', function (assert) {
            assert.strictEqual(readWorkspace(null), null);
            assert.strictEqual(readWorkspace({ name: 'no id' }), null);
            assert.deepEqual(readWorkspace({ uuid: 'u', name: 'A', is_default: 1, is_active: 1, active_tab_id: 't', tabs: [{ id: 't' }] }), {
                id: 'u',
                name: 'A',
                isDefault: true,
                isActive: true,
                activeTabId: 't',
                tabs: [{ id: 't' }],
            });
            assert.deepEqual(readWorkspace({ public_id: 'p', isDefault: true, isActive: false, activeTabId: 'x' }), {
                id: 'p',
                name: undefined,
                isDefault: true,
                isActive: false,
                activeTabId: 'x',
                tabs: [],
            });
            assert.strictEqual(readWorkspace({ id: 7 }).id, '7');
            assert.strictEqual(readWorkspaceList([{ id: 'a' }, null]).length, 1);
            assert.strictEqual(readWorkspaceList({ workspaces: [{ id: 'a' }] }).length, 1);
            assert.deepEqual(readWorkspaceList({}), []);
            assert.deepEqual(readWorkspaceList(null), []);
        });
    });

    module('restore on boot', function () {
        test('a first boot creates the default workspace with the current page as a tab', async function (assert) {
            const service = await this.boot();

            assert.true(service.isRestored);
            assert.true(service.serverAvailable);
            assert.strictEqual(service.workspaces.length, 1);
            assert.strictEqual(service.activeWorkspace.name, DEFAULT_WORKSPACE_NAME);
            assert.true(service.activeWorkspace.isDefault);
            assert.strictEqual(service.tabs.length, 1);
            assert.strictEqual(service.activeTab.url, '/fleet-ops');
            assert.strictEqual(service.activeTab.module, 'Fleet-Ops');
            assert.strictEqual(service.activeTab.color, 'blue');

            await service.flush();
            assert.deepEqual(this.fetch.of('post')[0], ['post', 'workspaces', { name: DEFAULT_WORKSPACE_NAME, is_default: true }]);
            assert.strictEqual(service.activeWorkspace.id, 'srv-1');
            assert.strictEqual(this.fetch.of('put')[0][1], 'workspaces/srv-1/tabs');
            assert.strictEqual(this.fetch.of('patch').at(-1)[1], 'workspaces/srv-1/activate');
            assert.false(this.cached().dirty);
        });

        test('restore() is idempotent', async function (assert) {
            const service = await this.boot();
            const first = service.restore();
            assert.strictEqual(service.restore(), first);
            assert.strictEqual(this.fetch.of('get').length, 1);
        });

        test('the cache is applied before the server answers', async function (assert) {
            this.seed({
                activeWorkspaceId: 'w2',
                dirty: false,
                workspaces: [
                    { id: 'w1', name: 'Main', isDefault: true, tabs: [tabJSON('a', '/iam')], activeTabId: 'a' },
                    { id: 'w2', name: 'Ops', tabs: [tabJSON('b', '/fleet-ops')], activeTabId: 'b' },
                ],
            });
            let resolve;
            this.fetch.get = () => new Promise((r) => (resolve = r));

            const service = this.owner.lookup('service:workspace');
            const done = service.restore();

            assert.true(service.isRestored);
            assert.strictEqual(service.activeWorkspace.name, 'Ops');
            assert.strictEqual(service.activeTab.id, 'b', 'the current URL matches the cached tab');

            resolve({
                workspaces: [serverWorkspace('w1', 'Main', [tabJSON('a', '/iam')], { is_default: true }), serverWorkspace('w2', 'Ops', [tabJSON('b', '/fleet-ops')], { is_active: true })],
            });
            await done;
            await settled();
            assert.strictEqual(service.activeWorkspace.id, 'w2');
            assert.strictEqual(service.workspaces.length, 2);
        });

        test('the server wins over a clean cache', async function (assert) {
            this.seed({ activeWorkspaceId: 'w1', dirty: false, workspaces: [{ id: 'w1', name: 'Stale', isDefault: true, tabs: [] }] });
            this.fetch.getResponse = {
                workspaces: [
                    serverWorkspace('w1', 'Fresh', [tabJSON('a', '/iam')], { is_default: true }),
                    serverWorkspace('w9', 'Other', [tabJSON('z', '/fleet-ops')], { is_active: true, active_tab_id: 'z' }),
                ],
            };

            const service = await this.boot();
            assert.deepEqual(
                service.workspaces.map((ws) => ws.name),
                ['Fresh', 'Other']
            );
            assert.strictEqual(service.activeWorkspace.id, 'w9');
            assert.strictEqual(service.activeTab.id, 'z');
            assert.strictEqual(this.fetch.of('post').length, 0);
            assert.strictEqual(this.cached().workspaces[0].name, 'Fresh');
        });

        test('a deep link that matches no tab opens a new one', async function (assert) {
            this.fetch.getResponse = [serverWorkspace('w1', 'Main', [tabJSON('a', '/iam')], { is_default: true, is_active: true })];
            const service = await this.boot();

            assert.strictEqual(service.tabs.length, 2);
            assert.strictEqual(service.activeTab.url, '/fleet-ops');
            await service.flush();
            assert.strictEqual(this.fetch.of('put').length, 1, 'the new tab syncs');
        });

        module('a record link (board I)', function (hooks) {
            const LIST = 'console.fleet-ops.management.drivers.index.index';
            const RECORD = 'console.fleet-ops.management.drivers.index.details.index';
            const listTab = (id, extra = {}) => tabJSON(id, '/fleet-ops/management/drivers', { route: LIST, ...extra });

            hooks.beforeEach(function () {
                this.router.currentRouteName = RECORD;
                this.router.currentURL = '/fleet-ops/management/drivers/d1';
                this.router.currentRoute = routeInfo(RECORD, { public_id: 'd1' });
                this.router.routes['/fleet-ops/management/drivers'] = { name: LIST };
                this.router.routes['/fleet-ops/management/drivers/d2'] = { name: RECORD, params: { public_id: 'd2' } };
            });

            test('opens in the window on its list, restored, without a second window', async function (assert) {
                const iam = tabJSON('a', '/iam', { route: 'console.iam.index' });
                this.fetch.getResponse = [
                    serverWorkspace('w1', 'Main', [iam, listTab('b', { window: { zone: 'left-two-thirds', minimized: true } })], { is_default: true, is_active: true }),
                ];
                const service = await this.boot();

                assert.strictEqual(service.tabs.length, 2, 'no new window');
                assert.strictEqual(service.activeTab.id, 'b');
                assert.strictEqual(service.activeTab.url, '/fleet-ops/management/drivers/d1', 'the record over its list');
                assert.deepEqual(service.activeTab.window, { zone: 'left-two-thirds', minimized: false }, 'restored where it was');
            });

            test('focuses the window that has it popped out, back on its list', async function (assert) {
                const tab = listTab('b', { split: { url: '/fleet-ops/management/drivers/d1', title: 'Mira', ratio: 0.6, focus: 'split' } });
                this.fetch.getResponse = [serverWorkspace('w1', 'Main', [tabJSON('a', '/iam', { route: 'console.iam.index' }), tab], { is_default: true, is_active: true })];
                const service = await this.boot();

                assert.strictEqual(service.tabs.length, 2);
                assert.strictEqual(service.activeTab.id, 'b');
                assert.deepEqual(this.router.transitions.slice(-1), ['/fleet-ops/management/drivers']);
                assert.strictEqual(service.activeTab.url, '/fleet-ops/management/drivers');
                assert.strictEqual(service.activeTab.split.url, '/fleet-ops/management/drivers/d1');
            });

            test('a window on another record of the list takes it too; a map of another list does not', async function (assert) {
                const other = tabJSON('b', '/fleet-ops/management/drivers/d2', { route: RECORD });
                const map = tabJSON('m', '/fleet-ops', { route: 'console.fleet-ops.operations.orders.index.index' });
                this.fetch.getResponse = [serverWorkspace('w1', 'Main', [map, other], { is_default: true, is_active: true })];
                const service = await this.boot();

                assert.strictEqual(service.tabs.length, 2);
                assert.strictEqual(service.activeTab.id, 'b');
                assert.strictEqual(service.activeTab.url, '/fleet-ops/management/drivers/d1');
            });

            test('the window already at the link is restored', async function (assert) {
                const tab = tabJSON('b', '/fleet-ops/management/drivers/d1', { route: RECORD, window: { zone: 'top-left', minimized: true } });
                this.fetch.getResponse = [serverWorkspace('w1', 'Main', [tabJSON('a', '/iam', { route: 'console.iam.index' }), tab], { is_default: true, is_active: true })];
                this.router.routes['/fleet-ops/management/drivers/d1'] = { name: RECORD, params: { public_id: 'd1' } };
                const service = await this.boot();

                assert.strictEqual(service.activeTab.id, 'b');
                assert.deepEqual(service.activeTab.window, { zone: 'top-left', minimized: false });
            });

            test('else a new window filling the area, the record over its full-width list', async function (assert) {
                this.fetch.getResponse = [serverWorkspace('w1', 'Main', [tabJSON('a', '/iam', { route: 'console.iam.index' })], { is_default: true, is_active: true })];
                const service = await this.boot();

                assert.strictEqual(service.tabs.length, 2);
                assert.strictEqual(service.activeTab.url, '/fleet-ops/management/drivers/d1');
                assert.deepEqual(service.activeTab.window, { zone: null, minimized: false });
            });

            test('a registered page on a virtual route is not a record: it fills the area', async function (assert) {
                const VIRTUAL = 'console.admin.virtual';
                this.router.currentRouteName = VIRTUAL;
                this.router.currentURL = '/admin/platform?view=messaging';
                this.router.currentRoute = routeInfo(VIRTUAL, { slug: 'platform' });
                this.fetch.getResponse = [serverWorkspace('w1', 'Main', [tabJSON('a', '/iam', { route: 'console.iam.index' })], { is_default: true, is_active: true })];
                const service = await this.boot();

                assert.strictEqual(service.tabs.length, 2);
                assert.deepEqual(service.activeTab.window, { zone: null, minimized: false }, 'no window of its own beside a list');
            });

            test('else a new window where its list was last snapped, in any workspace', async function (assert) {
                this.fetch.getResponse = [
                    serverWorkspace('w1', 'Main', [tabJSON('a', '/iam', { route: 'console.iam.index' })], { is_default: true, is_active: true }),
                    serverWorkspace('w2', 'Ops', [listTab('z', { window: { zone: 'right-third', minimized: false } })]),
                ];
                const service = await this.boot();

                assert.strictEqual(service.activeWorkspace.id, 'w1');
                assert.strictEqual(service.activeTab.url, '/fleet-ops/management/drivers/d1');
                assert.strictEqual(service.activeTab.window.zone, 'right-third');
            });

            test('a list that filled the screen opens its record filling it too', async function (assert) {
                this.fetch.getResponse = [
                    serverWorkspace('w1', 'Main', [tabJSON('a', '/iam', { route: 'console.iam.index' })], { is_default: true, is_active: true }),
                    serverWorkspace('w2', 'Ops', [listTab('z')]),
                ];
                const service = await this.boot();
                assert.strictEqual(service.activeTab.window.zone, null);
            });
        });

        test('a page that is no record opens a new window filling the screen', async function (assert) {
            this.fetch.getResponse = [serverWorkspace('w1', 'Main', [tabJSON('a', '/iam')], { is_default: true, is_active: true })];
            const service = await this.boot();
            assert.strictEqual(service.activeTab.url, '/fleet-ops');
            assert.strictEqual(service.activeTab.window.zone, null);
        });

        test('restoring before the first transition adopts the page instead of overwriting the saved tab', async function (assert) {
            this.seed({ workspaces: [{ id: 'w1', isDefault: true, activeTabId: 'a', tabs: [tabJSON('a', '/fleet-ops')] }] });
            this.fetch.getError = new Error('offline');
            this.router.currentRouteName = null;
            this.router.currentURL = null;

            const service = await this.boot();
            assert.strictEqual(service.activeTab.id, 'a');

            this.go('/iam');
            assert.strictEqual(service.tabs.length, 2);
            assert.strictEqual(service.tabs[0].url, '/fleet-ops', 'the saved tab keeps its URL');
            assert.strictEqual(service.activeTab.url, '/iam');

            this.go('/storefront');
            assert.strictEqual(service.tabs.length, 2, 'later transitions update the active tab');
            assert.strictEqual(service.activeTab.url, '/storefront');
        });

        test('a dirty cache wins and is pushed to the server', async function (assert) {
            this.seed({
                activeWorkspaceId: 'local-ops',
                dirty: true,
                workspaces: [
                    { id: 'local-main', name: 'Main', isDefault: true, tabs: [tabJSON('a', '/fleet-ops')], activeTabId: 'a' },
                    { id: 'local-ops', name: 'Ops', tabs: [tabJSON('b', '/fleet-ops')], activeTabId: 'b' },
                    { id: 'w3', name: 'Renamed offline', tabs: [] },
                    { id: 'w4', name: 'Same', tabs: [] },
                ],
            });
            this.fetch.getResponse = {
                workspaces: [
                    serverWorkspace('srv-default', 'Default', [], { is_default: true }),
                    serverWorkspace('w3', 'Old name'),
                    serverWorkspace('w4', 'Same'),
                    serverWorkspace('gone', 'Deleted offline'),
                ],
            };

            const service = await this.boot();

            assert.strictEqual(service.workspaces[0].id, 'srv-default', 'the local default takes the server default id');
            assert.strictEqual(service.workspaces[1].id, 'srv-1', 'other local workspaces are created');
            assert.strictEqual(service.activeWorkspace.id, 'srv-1');
            assert.deepEqual(
                this.fetch.of('patch').map(([, path, data]) => [path, data]),
                [
                    ['workspaces/srv-default', { name: 'Main' }],
                    ['workspaces/w3', { name: 'Renamed offline' }],
                    ['workspaces/srv-1/activate', {}],
                ]
            );
            assert.deepEqual(
                this.fetch.of('delete').map(([, path]) => path),
                ['workspaces/gone']
            );
            assert.deepEqual(
                this.fetch.of('put').map(([, path]) => path),
                ['workspaces/srv-default/tabs', 'workspaces/srv-1/tabs'],
                'w3 and w4 have the tabs the server already has (none), so they are not sent'
            );
            assert.false(this.cached().dirty);
        });

        test('an empty server takes the cached workspaces', async function (assert) {
            this.seed({ workspaces: [{ id: 'w1', name: 'Main', isDefault: true, tabs: [tabJSON('a', '/fleet-ops')], activeTabId: 'a' }] });
            const service = await this.boot();
            assert.strictEqual(service.activeWorkspace.id, 'srv-1');
            assert.strictEqual(this.fetch.of('post')[0][2].name, 'Main');
        });

        test('a failing endpoint leaves the service on the cache only', async function (assert) {
            this.fetch.getError = new Error('404');
            const service = await this.boot();

            assert.false(service.serverAvailable);
            assert.strictEqual(service.tabs.length, 1);
            assert.true(this.cached().dirty, 'unsynced changes are marked for the next server boot');

            service.openTab('/iam');
            await settled();
            assert.strictEqual(this.fetch.calls.length, 1, 'only the boot GET was sent');
            assert.strictEqual(this.cached().workspaces[0].tabs.length, 2, 'the cache still updates');
            await service.flush();
            assert.strictEqual(this.fetch.calls.length, 1, 'flush is a no-op offline');

            this.fetch.getError = null;
            this.fetch.getResponse = { workspaces: [] };
            await service.reload();
            assert.true(service.serverAvailable);
            assert.strictEqual(this.fetch.of('post').length, 1, 'reload pushes the cached workspace');
        });

        test('broken storage does not break boot', async function (assert) {
            const restore = breakStorage();
            try {
                const service = await this.boot();
                assert.strictEqual(service.tabs.length, 1);
                service.openTab('/iam');
                service.flushCache();
                assert.strictEqual(service.tabs.length, 2, 'a failed write is not thrown');
            } finally {
                restore();
            }
        });

        test('broken legacy storage does not break boot either', async function (assert) {
            this.cache.throwOnGet = true;
            const service = await this.boot();
            assert.strictEqual(service.tabs.length, 1);
        });

        test('a boot outside the console tracks nothing until a console route', async function (assert) {
            this.router.currentRouteName = 'auth.login';
            this.router.currentURL = '/login';
            const service = await this.boot();

            assert.strictEqual(service.workspaces.length, 0);
            assert.strictEqual(service.activeTab, null);
            assert.deepEqual(service.tabs, []);

            this.go('/iam');
            await settled();
            assert.strictEqual(service.activeTab.url, '/iam');
        });
    });

    module('router sync', function () {
        test('the active tab follows the router', async function (assert) {
            const service = await this.boot();
            const tab = service.activeTab;

            this.go('/fleet-ops/operations/orders/o1');
            assert.strictEqual(service.activeTab, tab, 'same tab');
            assert.strictEqual(tab.url, '/fleet-ops/operations/orders/o1');
            assert.strictEqual(tab.route, 'console.fleet-ops.operations.orders.view');
            assert.deepEqual(tab.models, ['o1']);
            assert.strictEqual(tab.module, 'Orders', 'longest menu route wins');
            assert.strictEqual(tab.color, 'green');

            this.go('/fleet-ops/management/drivers?status=active');
            assert.deepEqual(tab.query, { status: 'active' });

            assert.strictEqual(tab.module, 'Fleet-Ops');

            this.go('/iam');
            assert.strictEqual(tab.module, 'Fleet-Ops', 'a route with no menu item keeps the module');
        });

        test('routes outside the console and substates are ignored', async function (assert) {
            const service = await this.boot();
            this.router.go('auth.login', '/login');
            this.router.go('console.fleet-ops.loading', '/fleet-ops');
            assert.strictEqual(service.activeTab.url, '/fleet-ops');
        });

        test('nothing is tracked before restore', function (assert) {
            const service = this.owner.lookup('service:workspace');
            this.go('/iam');
            assert.strictEqual(service.workspaces.length, 0);
        });

        test('the active tab title is the context bar last crumb once the route settles', async function (assert) {
            const service = await this.boot();
            const tab = service.activeTab;

            this.contextBar.crumbs = [{ label: 'Fleet-Ops' }, { label: 'Orders' }];
            assert.strictEqual(tab.title, 'Orders');

            this.contextBar.crumbs = [{ label: 'Fleet-Ops' }, { label: 'Orders' }, { label: 'Map', tabTitle: 'Orders · Map' }];
            assert.strictEqual(tab.title, 'Orders · Map', 'a crumb can title its tab differently');

            this.router.trigger('routeWillChange', {});
            assert.strictEqual(tab.title, tab.savedTitle, 'mid-transition shows the saved title');
            assert.strictEqual(tab.savedTitle, 'Orders · Map', 'the page it is leaving: not a name from its route');

            this.router.trigger('routeWillChange', { queryParamsOnly: true });
            this.router.trigger('routeDidChange', {});
            this.contextBar.crumbs = [];
            assert.strictEqual(tab.title, tab.savedTitle, 'no crumbs → saved title');

            this.contextBar.crumbs = 'bad';
            assert.strictEqual(tab.title, tab.savedTitle);

            this.contextBar.crumbs = [{ label: 'Live' }];
            assert.strictEqual(service.liveTitleFor(new WorkspaceTab()), null, 'inactive tabs have no live title');
            assert.strictEqual(service.activeTab.toJSON().title, 'Live', 'the live title is persisted');
        });

        test('listeners are removed on destroy, and a router without events is tolerated', async function (assert) {
            const service = await this.boot();
            // The console lock it reads listens to the router too.
            this.owner.lookup('service:console-lock').destroy();
            service.destroy();
            await settled();
            assert.false(this.router.has('routeDidChange'));

            this.owner.unregister('service:router');
            this.owner.register('service:router', class extends Service {});
            const bare = this.owner.factoryFor('service:workspace').create();
            assert.ok(bare);
            bare.destroy();
            await settled();
        });
    });

    module('while the console is locked', function (hooks) {
        const LOCK = { routes: ['console.settings'], landing: { route: 'console.settings' }, reason: 'Subscription ended' };

        hooks.beforeEach(function () {
            this.router.transitionTo = (route) => this.router.go(route, '/settings');
            this.lock = this.owner.lookup('service:console-lock');
        });

        hooks.afterEach(function () {
            consoleLockState.locks = [];
        });

        test('the tabs keep their pages, and follow the router again once it opens', async function (assert) {
            const service = await this.boot();
            const tab = service.activeTab;

            this.lock.lock('test', LOCK);
            assert.strictEqual(this.router.currentURL, '/settings', 'the lock led away');
            assert.strictEqual(tab.url, '/fleet-ops', 'the tab did not go along');
            assert.strictEqual(service.tabs.length, 1);

            this.lock.unlock('test');
            this.go('/iam');
            assert.strictEqual(service.activeTab.url, '/iam');
            assert.true(
                service.tabs.some((open) => open.url === '/fleet-ops'),
                'the page it had is still there'
            );
        });

        test('nothing opens in a tab, a split or a workspace', async function (assert) {
            const service = await this.boot();
            this.lock.lock('test', LOCK);

            assert.strictEqual(service.openTab('/iam'), null);
            assert.strictEqual(service.focusTab(service.activeTab.id), null);
            assert.strictEqual(service.openSplit('/iam'), null);
            assert.strictEqual(service.switchWorkspace(service.activeWorkspace.id), null);
            assert.strictEqual(await service.unparkPanel('p1'), null);
            assert.strictEqual(service.tabs.length, 1);
        });

        test('restoring adds no tab for the page the lock led to', async function (assert) {
            this.lock.lock('test', LOCK);
            const service = await this.boot();
            assert.strictEqual(service.tabs.length, 0);

            this.lock.unlock('test');
            this.go('/iam');
            assert.strictEqual(service.activeTab.url, '/iam');
        });
    });

    module('tabs', function () {
        test('openTab with a route name focuses a new tab', async function (assert) {
            const service = await this.boot();
            const opened = [];
            service.on('tab.opened', (tab) => opened.push(tab.url));

            const tab = service.openTab('console.fleet-ops.operations.orders', { title: 'Orders list' });
            assert.strictEqual(tab.url, '/fleet-ops/operations/orders');
            assert.strictEqual(tab.savedTitle, 'Orders list');
            assert.strictEqual(service.activeTab, tab);
            assert.deepEqual(this.router.transitions, ['/fleet-ops/operations/orders']);
            assert.deepEqual(opened, ['/fleet-ops/operations/orders']);
        });

        test('openTab with models and query', async function (assert) {
            const service = await this.boot();
            const tab = service.openTab('console.fleet-ops.operations.orders.view', { models: { id: 'o1' }, query: { tab: 'details' }, background: true });
            assert.strictEqual(tab.url, '/fleet-ops/operations/orders/view/o1?tab=details');
            assert.deepEqual(tab.models, ['o1']);
            assert.deepEqual(tab.query, { tab: 'details' });

            const plain = service.openTab('console.fleet-ops.operations.orders.view', { models: ['o2'], query: null, background: true });
            assert.deepEqual(plain.models, ['o2']);
            const bare = service.openTab('console.storefront', { models: null, background: true });
            assert.deepEqual(bare.models, [null]);
        });

        test('openTab with a URL, in the background', async function (assert) {
            const service = await this.boot();
            const first = service.activeTab;

            const tab = service.openTab('/fleet-ops/operations/orders/o1', { background: true });
            assert.strictEqual(tab.route, 'console.fleet-ops.operations.orders.view');
            assert.deepEqual(tab.models, ['o1']);
            assert.strictEqual(service.activeTab, first, 'background tabs do not take focus');
            assert.deepEqual(this.router.transitions, []);

            const unknown = service.openTab('/somewhere/else', { background: true });
            assert.strictEqual(unknown.route, null);
            assert.strictEqual(unknown.title, '/somewhere/else');
        });

        test('openTab focuses an existing tab at the same URL', async function (assert) {
            const service = await this.boot();
            const iam = service.openTab('/iam');
            this.go('/iam');
            service.openTab('/fleet-ops');
            assert.strictEqual(service.tabs.length, 2);
            assert.strictEqual(service.activeTab.url, '/fleet-ops');

            assert.strictEqual(service.openTab('/iam', { background: true }), iam);
            assert.strictEqual(service.activeTab.url, '/fleet-ops', 'background keeps focus');
            assert.strictEqual(service.openTab('/iam'), iam);
            assert.strictEqual(service.activeTab, iam);
        });

        test('openTab with leaveAt leaves the tab being left at that URL', async function (assert) {
            const service = await this.boot();
            this.go('/fleet-ops/operations/orders/o1');
            const first = service.activeTab;
            assert.strictEqual(first.url, '/fleet-ops/operations/orders/o1');

            const tab = service.openTab('/fleet-ops/operations/orders/o1', { title: 'o1', leaveAt: '/fleet-ops/operations/orders' });
            assert.notStrictEqual(tab, first, 'a new tab, though the old one was at that URL');
            assert.strictEqual(service.activeTab, tab);
            assert.strictEqual(first.url, '/fleet-ops/operations/orders');
            assert.strictEqual(first.route, 'console.fleet-ops.operations.orders.index');
            assert.deepEqual(this.router.transitions, [], 'already on the page: no transition');

            service.focusTab(first.id);
            assert.deepEqual(this.router.transitions, ['/fleet-ops/operations/orders'], 'going back lands on the list');
        });

        test('openTab ignores leaveAt in the background or when it is unknown', async function (assert) {
            const service = await this.boot();
            const first = service.activeTab;
            service.openTab('/iam', { background: true, leaveAt: '/storefront' });
            assert.strictEqual(first.url, '/fleet-ops');

            service.openTab('/storefront', { leaveAt: 'console.broken' });
            assert.strictEqual(first.url, '/fleet-ops', 'an unknown leaveAt changes nothing');
        });

        test('openTab refuses bad input', async function (assert) {
            const service = await this.boot();
            assert.strictEqual(service.openTab(''), null);
            assert.strictEqual(service.openTab(null), null);
            assert.strictEqual(service.openTab('console.broken'), null);
            assert.strictEqual(service.tabs.length, 1);
        });

        test('openTab before restore creates the default workspace', function (assert) {
            const service = this.owner.lookup('service:workspace');
            service.openTab('/iam', { background: true });
            assert.strictEqual(service.workspaces.length, 1);
            assert.true(service.activeWorkspace.isDefault);
        });

        test('the cap closes the oldest unpinned tab and fires tab.evicted', async function (assert) {
            const service = await this.boot();
            const evicted = [];
            service.on('tab.evicted', (tab, ws) => evicted.push([tab.url, ws.id]));

            const first = service.activeTab;
            const tabs = [];
            for (let i = 1; i < MAX_TABS; i++) {
                tabs.push(service.openTab(`/page/${i}`, { background: true }));
            }
            assert.strictEqual(service.tabs.length, MAX_TABS);

            service.pinTab(tabs[0].id, true);
            tabs[1].openedAt = 1;
            service.openTab('/page/new', { background: true });

            assert.strictEqual(service.tabs.length, MAX_TABS);
            assert.deepEqual(evicted, [['/page/2', service.activeWorkspace.id]], 'the oldest unpinned tab, not the pinned or active one');
            assert.ok(service.tabs.includes(first));
        });

        test('when every other tab is pinned nothing opens and tab.limit fires', async function (assert) {
            const service = await this.boot();
            let limited = 0;
            service.on('tab.limit', () => limited++);

            for (let i = 1; i < MAX_TABS; i++) {
                service.pinTab(service.openTab(`/page/${i}`, { background: true }).id, true);
            }

            assert.strictEqual(service.openTab('/page/more'), null);
            assert.strictEqual(limited, 1);
            assert.strictEqual(service.tabs.length, MAX_TABS);
        });

        test('closeTab', async function (assert) {
            const service = await this.boot();
            const closed = [];
            service.on('tab.closed', (tab) => closed.push(tab.url));

            const a = service.activeTab;
            const b = service.openTab('/iam');
            this.go('/iam');
            const c = service.openTab('/storefront', { background: true });

            assert.false(service.closeTab('nope'));
            assert.true(service.closeTab(c.id), 'an inactive tab');
            assert.strictEqual(service.activeTab, b);

            service.openTab('/storefront', { background: true });
            assert.true(service.closeTab(b.id), 'the active tab focuses its right neighbour');
            assert.strictEqual(service.activeTab.url, '/storefront');

            assert.true(service.closeTab(service.activeTab.id), 'the last one on the right focuses the left');
            assert.strictEqual(service.activeTab, a);

            assert.true(service.closeTab(a.id));
            assert.strictEqual(service.activeTab, null);
            assert.deepEqual(service.tabs, []);
            assert.deepEqual(closed, ['/storefront', '/iam', '/storefront', '/fleet-ops']);

            this.go('/iam');
            assert.strictEqual(service.activeTab.url, '/iam', 'the next page becomes a tab');
        });

        test('closeTab without an active workspace', function (assert) {
            const service = this.owner.lookup('service:workspace');
            assert.false(service.closeTab('x'));
        });

        test('focusTab transitions to the saved URL and restores scroll', async function (assert) {
            const element = document.createElement('div');
            element.setAttribute('data-canvas-layer', 'content');
            element.style.cssText = 'height:50px;width:50px;overflow:auto';
            element.innerHTML = '<div style="height:500px;width:500px"></div>';
            document.body.appendChild(element);

            try {
                const service = await this.boot();
                const a = service.activeTab;
                element.scrollTop = 120;
                element.scrollLeft = 30;

                const b = service.openTab('/iam');
                assert.deepEqual(a.scroll, { top: 120, left: 30 }, 'leaving saves scroll');
                await settled();
                assert.strictEqual(element.scrollTop, 0, 'a new tab starts at the top');

                element.scrollTop = 10;
                assert.strictEqual(service.focusTab(a.id), a);
                await settled();
                assert.strictEqual(this.router.currentURL, '/fleet-ops');
                assert.strictEqual(element.scrollTop, 120);
                assert.strictEqual(element.scrollLeft, 30);
                assert.deepEqual(b.scroll, { top: 10, left: 0 });

                assert.strictEqual(service.focusTab(a.id), a, 'focusing the active tab is a no-op');
                assert.strictEqual(service.focusTab('nope'), null);
            } finally {
                element.remove();
            }
        });

        test('focusTab survives a failing or redirected transition', async function (assert) {
            const service = await this.boot();
            const iam = service.openTab('/iam', { background: true });

            this.router.failNextTransition = true;
            service.focusTab(iam.id);
            assert.strictEqual(service.activeTab, iam);

            service.focusTab(service.tabs[0].id);
            this.router.routes['/elsewhere'] = { name: 'console.storefront.index' };
            const other = service.openTab('/elsewhere', { background: true });
            delete this.router.routes['/elsewhere'];
            service.focusTab(other.id);
            this.go('/storefront');
            assert.strictEqual(other.url, '/storefront', 'a redirect updates the tab');
        });

        test('focusTab on a tab with no URL just arrives', async function (assert) {
            const service = await this.boot();
            service.activeWorkspace.tabs = [...service.tabs, new WorkspaceTab({ id: 'x' }, service)];
            assert.strictEqual(service.focusTab('x').id, 'x');
            assert.deepEqual(this.router.transitions, []);
        });

        test('focusNext / focusPrev wrap around', async function (assert) {
            const service = this.owner.lookup('service:workspace');
            assert.strictEqual(service.focusNext(), null, 'no tabs');

            await this.boot();
            const a = service.activeTab;
            const b = service.openTab('/iam', { background: true });
            const c = service.openTab('/storefront', { background: true });

            assert.strictEqual(service.focusNext(), b);
            assert.strictEqual(service.focusNext(), c);
            assert.strictEqual(service.focusNext(), a);
            assert.strictEqual(service.focusPrev(), c);

            service.activeWorkspace.activeTabId = null;
            assert.strictEqual(service.focusNext(), b, 'with no active tab, starts from the first');
        });

        test('moveTab keeps pinned tabs first', async function (assert) {
            const service = await this.boot();
            const a = service.activeTab;
            const b = service.openTab('/iam', { background: true });
            const c = service.openTab('/storefront', { background: true });
            const urls = () => service.tabs.map((tab) => tab.url);

            assert.true(service.moveTab(c.id, 0));
            assert.deepEqual(urls(), ['/storefront', '/fleet-ops', '/iam']);

            assert.true(service.moveTab(c.id, 99));
            assert.deepEqual(urls(), ['/fleet-ops', '/iam', '/storefront']);

            service.pinTab(c.id, true);
            assert.deepEqual(urls(), ['/storefront', '/fleet-ops', '/iam'], 'pinning moves to the end of the pinned group');

            assert.true(service.moveTab(a.id, 0));
            assert.deepEqual(urls(), ['/storefront', '/fleet-ops', '/iam'], 'unpinned tabs stay after pinned ones');

            assert.true(service.moveTab(c.id, 'x'));
            service.pinTab(b.id);
            assert.true(service.moveTab(b.id, 5));
            assert.deepEqual(urls(), ['/storefront', '/iam', '/fleet-ops'], 'pinned tabs stay in the pinned group');

            service.pinTab(c.id, false);
            assert.deepEqual(urls(), ['/iam', '/storefront', '/fleet-ops'], 'unpinning moves just after the pinned group');
            assert.false(c.pinned);

            assert.false(service.moveTab('nope', 0));
            assert.false(service.pinTab('nope'));
        });

        test('updateTab', async function (assert) {
            const service = await this.boot();
            const tab = service.activeTab;

            assert.strictEqual(service.updateTab('nope', {}), null);
            service.updateTab(tab.id, { title: 'T', module: 'M', color: 'red', badge: 4, status: 'warn' });
            assert.deepEqual([tab.savedTitle, tab.module, tab.color, tab.badge, tab.status], ['T', 'M', 'red', 4, 'warn']);

            service.updateTab(tab.id, { module: null, color: undefined, badge: null, status: 'nope' });
            assert.deepEqual([tab.module, tab.color, tab.badge, tab.status], [null, null, null, null]);
            assert.strictEqual(service.updateTab(tab.id), tab);
            assert.strictEqual(service.getTab('nope'), null);
        });
    });

    module('workspaces', function () {
        test('create, rename, switch and delete', async function (assert) {
            const service = await this.boot();
            const main = service.activeWorkspace;
            const switched = [];
            service.on('workspace.switched', (ws) => switched.push(ws.name));

            const ops = service.createWorkspace('  Ops  ');
            assert.strictEqual(ops.name, 'Ops');
            assert.strictEqual(service.activeWorkspace, main, 'creating does not switch');
            assert.strictEqual(service.createWorkspace().name, DEFAULT_WORKSPACE_NAME);

            assert.true(service.renameWorkspace(ops.id, ' Dispatch '));
            assert.strictEqual(ops.name, 'Dispatch');
            assert.false(service.renameWorkspace(ops.id, '   '));
            assert.false(service.renameWorkspace('nope', 'x'));

            assert.strictEqual(service.switchWorkspace(ops.id), ops);
            assert.strictEqual(service.tabs.length, 1, 'an empty workspace starts with the current page');
            assert.strictEqual(service.activeTab.url, '/fleet-ops');

            service.openTab('/iam');
            assert.strictEqual(service.switchWorkspace(main.id), main);
            assert.strictEqual(this.router.currentURL, '/fleet-ops', 'switching goes to that workspace’s active tab');
            assert.strictEqual(service.switchWorkspace(main.id), main, 'already active');
            assert.strictEqual(service.switchWorkspace('nope'), null);

            service.switchWorkspace(ops.id);
            assert.strictEqual(this.router.currentURL, '/iam');
            assert.deepEqual(switched, ['Dispatch', 'Workspace', 'Dispatch']);

            assert.false(service.deleteWorkspace(main.id), 'the default cannot be deleted');
            assert.false(service.deleteWorkspace('nope'));
            assert.true(service.deleteWorkspace(ops.id));
            assert.strictEqual(service.activeWorkspace, main, 'deleting the active workspace switches to the default');
            assert.strictEqual(service.workspaces.length, 2);

            await service.flush();
            const paths = this.fetch.calls.map(([method, path]) => `${method} ${path}`);
            assert.ok(paths.includes('post workspaces'));
            assert.notOk(
                paths.some((path) => path.startsWith('delete')),
                'a workspace deleted before it synced never reaches the server'
            );
            assert.notOk(paths.includes('patch workspaces/local'), 'renames of unsynced workspaces ride on the create');
        });

        test('the last workspace cannot be deleted; a non-default one falls back to another', async function (assert) {
            this.fetch.getResponse = { workspaces: [serverWorkspace('w1', 'A', [tabJSON('a', '/fleet-ops')], { is_active: true }), serverWorkspace('w2', 'B', [tabJSON('b', '/iam')])] };
            const service = await this.boot();
            assert.true(service.deleteWorkspace('w1'));
            assert.strictEqual(service.activeWorkspace.id, 'w2');
            assert.false(service.deleteWorkspace('w2'));

            await service.flush();
            assert.deepEqual(
                this.fetch.of('delete').map(([, path]) => path),
                ['workspaces/w1']
            );
        });

        test('a user holds at most MAX_WORKSPACES workspaces', async function (assert) {
            const service = await this.boot();
            for (let i = 1; i < MAX_WORKSPACES; i++) {
                assert.ok(service.createWorkspace(`W${i}`));
            }
            assert.strictEqual(service.workspaces.length, MAX_WORKSPACES);
            assert.strictEqual(service.createWorkspace('one too many'), null);
        });

        test('synced workspace changes reach the server in order', async function (assert) {
            const service = await this.boot();
            await service.flush();
            this.fetch.calls = [];

            const ops = service.createWorkspace('Ops');
            await service.flush();
            service.renameWorkspace(ops.id, 'Dispatch');
            service.deleteWorkspace(ops.id);
            await settled();

            assert.deepEqual(
                this.fetch.calls.map(([method, path]) => `${method} ${path}`),
                ['post workspaces', 'put workspaces/srv-2/tabs', 'delete workspaces/srv-2']
            );
        });
    });

    module('sync', function () {
        test('changes are debounced into one sync', async function (assert) {
            const service = await this.boot();
            this.fetch.calls = [];

            service.openTab('/iam', { background: true });
            service.openTab('/storefront', { background: true });
            service.moveTab(service.tabs[2].id, 0);
            assert.strictEqual(this.fetch.calls.length, 0, 'nothing sent yet');
            assert.true(this.cached().dirty, 'the cache is written at once');
            assert.strictEqual(this.cached().workspaces[0].tabs.length, 3);

            await settled();
            assert.deepEqual(
                this.fetch.calls.map(([method]) => method),
                ['put']
            );
            const [, , body] = this.fetch.calls[0];
            assert.deepEqual(
                body.tabs.map((tab) => tab.url),
                ['/storefront', '/fleet-ops', '/iam']
            );
            assert.strictEqual(body.active_tab_id, service.activeTab.id);
            assert.false(this.cached().dirty);
        });

        test('tabs without a url are not sent, and their active id is cleared', async function (assert) {
            const service = await this.boot();
            await service.flush();
            this.fetch.calls = [];

            service.activeWorkspace.tabs = [...service.tabs, new WorkspaceTab({ id: 'nourl', status: 'warn' }, service)];
            service.focusTab('nourl');
            await service.flush();

            const [, , body] = this.fetch.of('put')[0];
            assert.deepEqual(
                body.tabs.map((tab) => tab.url),
                ['/fleet-ops']
            );
            assert.strictEqual(body.active_tab_id, null);
            assert.strictEqual(body.tabs[0].status, null);
        });

        test('concurrent flushes share one sync', async function (assert) {
            const service = await this.boot();
            const first = service.flush();
            assert.strictEqual(service.flush(), first);
            await first;
        });

        test('a failed sync keeps the work and fires sync.failed', async function (assert) {
            const failures = [];
            this.owner.lookup('service:workspace').on('sync.failed', (error) => failures.push(error.message));
            this.fetch.failMethods.add('post');
            const service = await this.boot();
            await service.flush();
            assert.deepEqual(failures, ['post failed', 'post failed']);
            assert.true(this.cached().dirty);

            this.fetch.failMethods.clear();
            this.fetch.failMethods.add('put');
            await service.flush();
            assert.deepEqual(failures, ['post failed', 'post failed', 'put failed']);

            this.fetch.failMethods.clear();
            await service.flush();
            assert.false(this.cached().dirty);
            assert.strictEqual(this.fetch.of('put').length, 2, 'the failed tab write is retried');
        });

        test('a create response without an id leaves the workspace local', async function (assert) {
            this.fetch.post = (path, data) => {
                this.fetch.calls.push(['post', path, data]);
                return Promise.resolve({});
            };
            const service = await this.boot();
            await service.flush();
            assert.ok(service.activeWorkspace.id.startsWith('local-'));
            assert.strictEqual(this.fetch.of('put').length, 0);
            assert.strictEqual(this.fetch.of('patch').length, 0, 'a local workspace is not activated');
        });
    });

    module('parked panels', function () {
        test('parkPanel and unparkPanel on the active tab', async function (assert) {
            const service = await this.boot();
            const model = { id: 'o1', name: 'Order 1', constructor: { modelName: 'order' } };
            const overlay = { id: 'p1', title: 'Order 1', size: 'md', model, content: 'x' };
            this.panels.open(overlay);
            this.panels.activeTabs.p1 = 'details';
            const events = [];
            service.on('panel.parked', (d) => events.push(`parked ${d.id}`));
            service.on('panel.unparked', (d) => events.push(`unparked ${d.id}`));

            const descriptor = service.parkPanel('p1');
            assert.deepEqual(descriptor, { id: 'p1', title: 'Order 1', size: 'md', activeTab: 'details', resource: { type: 'order', id: 'o1' }, restore: null });
            assert.deepEqual(service.activeTab.parked, [descriptor]);
            assert.false(this.panels.isOpen('p1'));
            assert.true(this.panels.isParked('p1'));
            assert.deepEqual(this.cached().workspaces[0].tabs[0].parked, [descriptor], 'parked panels serialize');

            assert.strictEqual(await service.unparkPanel('p1'), overlay);
            assert.true(this.panels.isOpen('p1'));
            assert.deepEqual(service.activeTab.parked, []);
            assert.deepEqual(events, ['parked p1', 'unparked p1']);

            assert.strictEqual(await service.unparkPanel('p1'), null, 'not parked any more');
        });

        test('parkPanel accepts a definition that is not open, and refuses junk', async function (assert) {
            const service = this.owner.lookup('service:workspace');
            assert.strictEqual(service.parkPanel({ id: 'p' }), null, 'no active tab');

            await this.boot();
            assert.strictEqual(service.parkPanel('missing'), null);
            assert.strictEqual(service.parkPanel({ title: 'no id' }), null);
            assert.strictEqual(service.parkPanel(42), null);

            const overlay = { id: 'p2', name: 'Named', restore: { type: 'thing', ref: 1 }, resource: { id: 'x' } };
            const descriptor = service.parkPanel(overlay);
            assert.deepEqual(descriptor, { id: 'p2', title: 'Named', size: null, activeTab: null, resource: null, restore: { type: 'thing', ref: 1 } });

            const vehicle = { id: 'p2', resource: { public_id: 'pub', id: 3, _internalModel: { modelName: 'vehicle' } } };
            const again = service.parkPanel(vehicle);
            assert.deepEqual(again.resource, { type: 'vehicle', id: '3' });
            assert.strictEqual(again.title, 'pub');
            assert.strictEqual(service.activeTab.parked.length, 1, 'parking the same id replaces it');

            assert.strictEqual(await service.unparkPanel('p2'), vehicle, 'the live definition reopens');
            assert.true(this.panels.isOpen('p2'));
        });

        test('a page parks as its URL and comes back by going there', async function (assert) {
            const service = await this.boot();
            const descriptor = service.parkPanel({ id: 'sheet:o1', title: 'o1', url: '/fleet-ops/operations/orders/o1' });
            assert.deepEqual(descriptor, { id: 'sheet:o1', title: 'o1', size: null, activeTab: null, resource: null, restore: null, url: '/fleet-ops/operations/orders/o1' });
            assert.deepEqual(this.cached().workspaces[0].tabs[0].parked, [descriptor], 'the URL is saved');
            assert.false(this.panels.isParked('sheet:o1'), 'nothing went to the panel stack');

            assert.strictEqual(await service.unparkPanel('sheet:o1'), descriptor);
            assert.deepEqual(this.router.transitions, ['/fleet-ops/operations/orders/o1']);
            assert.deepEqual(service.activeTab.parked, []);
            assert.strictEqual(this.panels.overlays.length, 0, 'no overlay opened');
        });

        test('a parked page survives a reload', async function (assert) {
            this.seed({
                activeWorkspaceId: 'w1',
                workspaces: [
                    {
                        id: 'w1',
                        isDefault: true,
                        activeTabId: 'a',
                        tabs: [tabJSON('a', '/fleet-ops', { parked: [{ id: 'sheet:o1', title: 'o1', url: '/fleet-ops/operations/orders/o1' }] })],
                    },
                ],
            });
            this.fetch.getError = new Error('offline');
            const service = await this.boot();
            assert.strictEqual(service.activeTab.parked[0].url, '/fleet-ops/operations/orders/o1');
            await service.unparkPanel('sheet:o1');
            assert.deepEqual(this.router.transitions.slice(-1), ['/fleet-ops/operations/orders/o1']);
        });

        test('only a path is kept as a URL', async function (assert) {
            const service = await this.boot();
            assert.false('url' in service.parkPanel({ id: 'a', url: 'https://evil.test/x' }));
            assert.false('url' in service.parkPanel({ id: 'b', url: 42 }));
        });

        test('unparking a panel on another tab focuses that tab', async function (assert) {
            const service = await this.boot();
            const a = service.activeTab;
            service.parkPanel({ id: 'p1' });
            service.openTab('/iam');

            await service.unparkPanel('p1');
            assert.strictEqual(service.activeTab, a);
            assert.true(this.panels.isOpen('p1'));
        });

        test('switching tabs parks the open stack and brings it back', async function (assert) {
            const service = await this.boot();
            const a = service.activeTab;
            this.panels.open({ id: 'one', content: 'x' });
            this.panels.open({ id: 'two', content: 'y' });

            const b = service.openTab('/iam');
            assert.deepEqual(this.panels.overlays, [], 'the stack is cleared for the new tab');
            assert.deepEqual(
                a.parked.map((panel) => [panel.id, panel.auto]),
                [
                    ['one', true],
                    ['two', true],
                ]
            );

            this.panels.open({ id: 'three', content: 'z' });
            service.focusTab(a.id);
            await settled();
            assert.deepEqual(
                this.panels.overlays.map((o) => o.id),
                ['one', 'two'],
                'the stack comes back in order'
            );
            assert.deepEqual(a.parked, []);
            assert.deepEqual(
                b.parked.map((panel) => panel.id),
                ['three']
            );
        });

        test('closing the active tab closes its open panels', async function (assert) {
            const service = await this.boot();
            service.openTab('/iam', { background: true });
            this.panels.open({ id: 'one', content: 'x' });
            service.closeTab(service.activeTab.id);
            assert.deepEqual(this.panels.closed, ['one']);
        });

        test('after a reload, parked panels are rebuilt by restorers', async function (assert) {
            this.seed({
                dirty: false,
                workspaces: [
                    {
                        id: 'w1',
                        isDefault: true,
                        activeTabId: 'a',
                        tabs: [
                            tabJSON('a', '/fleet-ops', {
                                parked: [
                                    { id: 'auto1', auto: true, activeTab: 'map', resource: { type: 'order', id: 'o1' } },
                                    { id: 'manual', resource: { type: 'order', id: 'o2' } },
                                    { id: 'custom', restore: { type: 'report' } },
                                    { id: 'orphan', resource: { type: 'ghost', id: 'g' } },
                                    { id: 'boom', restore: { type: 'broken' } },
                                ],
                            }),
                        ],
                    },
                ],
            });
            this.fetch.getError = new Error('offline');

            const service = this.owner.lookup('service:workspace');
            service.registerPanelRestorer('order', (descriptor) => ({ content: 'order', title: descriptor.resource.id }));
            service.registerPanelRestorer('report', async (descriptor) => ({ id: 'report-x', content: 'r', initialTab: 'keep', ...descriptor.restore }));
            service.registerPanelRestorer('broken', () => {
                throw new Error('nope');
            });
            assert.throws(() => service.registerPanelRestorer(null, () => {}), /needs a string type/);
            assert.throws(() => service.registerPanelRestorer('x', 'not a function'), /needs a string type/);

            await service.restore();
            await settled();

            assert.deepEqual(
                this.panels.opened.map((o) => [o.id, o.title, o.initialTab]),
                [['auto1', 'o1', 'map']],
                'auto-parked panels reopen on boot'
            );

            const restored = await service.unparkPanel('manual');
            assert.strictEqual(restored.title, 'o2');
            assert.strictEqual((await service.unparkPanel('custom')).id, 'report-x');
            assert.strictEqual(this.panels.opened.at(-1).initialTab, 'keep');
            assert.strictEqual(await service.unparkPanel('orphan'), null, 'no restorer drops the panel');
            assert.strictEqual(await service.unparkPanel('boom'), null, 'a throwing restorer drops the panel');
            assert.deepEqual(service.activeTab.parked, []);
        });

        test('without the resource-context-panel service, unparking returns null', async function (assert) {
            this.owner.unregister('service:resource-context-panel');
            const service = await this.boot();
            service.parkPanel({ id: 'p' });
            assert.strictEqual(await service.unparkPanel('p'), null);

            service.openTab('/iam');
            await settled();
            assert.strictEqual(service.activeTab.url, '/iam', 'switching tabs works without panels');
        });

        test('closing, evicting or deleting forgets parked panels', async function (assert) {
            this.fetch.getResponse = {
                workspaces: [
                    serverWorkspace('w1', 'A', [tabJSON('a', '/fleet-ops')], { is_default: true, is_active: true }),
                    serverWorkspace('w2', 'B', [tabJSON('b', '/iam', { parked: [{ id: 'q' }] })]),
                ],
            };
            const service = await this.boot();

            const closing = service.openTab('/storefront', { background: true });
            service.parkPanel({ id: 'p1' });
            closing.parked = [{ id: 'p2' }];
            assert.true(service.closeTab(closing.id));

            const old = service.openTab('/page/old', { background: true });
            old.parked = [{ id: 'p3' }];
            old.openedAt = 0;
            for (let i = 0; i < MAX_TABS; i++) {
                service.openTab(`/page/${i}`, { background: true });
            }
            assert.notOk(service.tabs.includes(old), 'evicted');

            assert.true(service.deleteWorkspace('w2'));
            assert.strictEqual(await service.unparkPanel('p3'), null);
        });
    });

    module('edge cases', function () {
        test('ids fall back when crypto.randomUUID is missing', function (assert) {
            const original = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
            Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true, writable: true });
            try {
                const tab = new WorkspaceTab();
                assert.ok(/^tab-[a-z0-9]+-/.test(tab.id), tab.id);
            } finally {
                if (original) {
                    Object.defineProperty(crypto, 'randomUUID', original);
                } else {
                    delete crypto.randomUUID;
                }
            }
            assert.strictEqual(typeof crypto.randomUUID, 'function');
        });

        test('odd router and context-bar data', async function (assert) {
            const service = await this.boot();
            const tab = service.activeTab;

            this.router.currentRoute = { name: 'console.iam', parent: null };
            this.router.currentRouteName = 'console.iam';
            this.router.currentURL = '/iam';
            this.router.trigger('routeDidChange', {});
            assert.deepEqual(tab.models, [], 'a route info without params');
            assert.deepEqual(tab.query, {});

            this.contextBar.crumbs = [{}];
            assert.strictEqual(tab.title, tab.savedTitle, 'a crumb without a label');

            this.router.recognizeNull = true;
            const unknown = service.openTab('/x', { background: true });
            assert.strictEqual(unknown.route, null);

            const store = service.openTab('console.storefront', { background: true });
            assert.strictEqual(store.module, null, 'a menu item without a title or colour');
            assert.strictEqual(store.color, null);

            this.owner.lookup('service:universe').headerMenuItems = undefined;
            assert.strictEqual(service.openTab('/fleet-ops/operations/orders', { background: true }).module, null, 'no menu items');

            assert.false(service.renameWorkspace(service.activeWorkspace.id));
            assert.deepEqual(new WorkspaceTab({ scroll: { top: 'x', left: 5 } }).scroll, { top: 0, left: 5 });
        });

        test('a rejected transition is swallowed', async function (assert) {
            const service = await this.boot();
            const iam = service.openTab('/iam', { background: true });
            this.router.rejectNextTransition = true;
            service.focusTab(iam.id);
            await settled();
            assert.strictEqual(service.activeTab, iam);
        });

        test('a workspace list with no active workspace falls back to the default', async function (assert) {
            const service = await this.boot();
            const main = service.activeWorkspace;
            service.createWorkspace('Other');
            service.activeWorkspaceId = null;
            service.openTab('/iam', { background: true });
            assert.strictEqual(service.activeWorkspace, main);

            service.activeWorkspaceId = null;
            main.isDefault = false;
            service.openTab('/storefront', { background: true });
            assert.strictEqual(service.activeWorkspace, main, 'else the first');
        });

        test('a full workspace of pinned tabs cannot adopt a new page', async function (assert) {
            const service = await this.boot();
            for (let i = 1; i < MAX_TABS; i++) {
                service.pinTab(service.openTab(`/page/${i}`, { background: true }).id, true);
            }
            service.pinTab(service.activeTab.id, true);
            service.activeWorkspace.activeTabId = null;
            assert.strictEqual(service.tabs.length, MAX_TABS);

            this.go('/iam');
            assert.strictEqual(service.activeTab, null, 'nothing to evict, so the page is not adopted');
            assert.false(service.tabs.some((tab) => tab.url === '/iam'));
        });

        test('restoring scroll and panels after the service is destroyed is skipped', async function (assert) {
            const service = await this.boot();
            this.panels.open({ id: 'one', content: 'x' });
            const a = service.activeTab;
            service.openTab('/iam');
            service.focusTab(a.id);
            service.destroy();
            await settled();
            assert.deepEqual(this.panels.overlays, [], 'nothing reopened');
        });
    });

    module('windows (D)', function () {
        test('normalizeWindow keeps a known zone and a minimized flag', function (assert) {
            assert.strictEqual(WINDOW_ZONES.length, 13);
            assert.true(WINDOW_ZONES.includes('bottom-half'));
            assert.true(WINDOW_ZONES.includes('right-half'));
            assert.deepEqual(normalizeWindow(null), { zone: null, minimized: false });
            assert.deepEqual(normalizeWindow('x'), { zone: null, minimized: false });
            assert.deepEqual(normalizeWindow({ zone: 'left-third', minimized: true }), { zone: 'left-third', minimized: true });
            assert.deepEqual(normalizeWindow({ zone: 'sideways', minimized: 'yes' }), { zone: null, minimized: false });
        });

        test('normalizeWindow keeps a record flag only when set', function (assert) {
            assert.deepEqual(normalizeWindow({ zone: 'right-third', record: true }), { zone: 'right-third', minimized: false, record: true });
            assert.deepEqual(normalizeWindow({ record: 'yes' }), { zone: null, minimized: false });
            assert.deepEqual(normalizeWindow({ record: false }), { zone: null, minimized: false });
        });

        module('record windows', function (hooks) {
            const LIST = 'console.fleet-ops.management.drivers.index.index';
            const RECORD = 'console.fleet-ops.management.drivers.index.details.index';

            hooks.beforeEach(function () {
                this.router.routes['/fleet-ops/management/drivers'] = { name: LIST };
                this.router.routes['/fleet-ops/management/drivers/d1'] = { name: RECORD, params: { public_id: 'd1' } };
            });

            test('a record pops out into a window of its own and its list stays behind', async function (assert) {
                const service = await this.boot();
                this.go('/fleet-ops/management/drivers/d1');
                const list = service.activeTab;

                const tab = service.openRecordWindow('/fleet-ops/management/drivers/d1', { title: 'Mira', leaveAt: '/fleet-ops/management/drivers' });
                assert.notStrictEqual(tab, list);
                assert.strictEqual(service.activeTab, tab);
                assert.deepEqual(tab.window, { zone: 'right-third', minimized: false, record: true });
                assert.strictEqual(list.url, '/fleet-ops/management/drivers', 'the list stays behind');

                service.snapTab(tab.id, 'left-half');
                assert.true(tab.window.record, 'snapping keeps it a record window');

                this.go('/fleet-ops/management/drivers');
                assert.false('record' in tab.window, 'a record window that leaves its record is a plain window');
            });

            test('↙ docks it back over its list', async function (assert) {
                const service = await this.boot();
                this.go('/fleet-ops/management/drivers/d1');
                const list = service.activeTab;
                const tab = service.openRecordWindow('/fleet-ops/management/drivers/d1', { leaveAt: '/fleet-ops/management/drivers' });

                assert.true(service.dockRecordWindow(tab.id));
                assert.notOk(service.getTab(tab.id), 'the record window closes');
                assert.strictEqual(service.activeTab, list);
                assert.strictEqual(list.url, '/fleet-ops/management/drivers/d1', 'the record over its list');
                assert.false(service.dockRecordWindow('nope'));
            });
        });

        test('a tab reads, copies and serializes its window', function (assert) {
            const tab = new WorkspaceTab({ url: '/a', window: { zone: 'top-right', minimized: true } });
            assert.deepEqual(tab.window, { zone: 'top-right', minimized: true });
            const json = tab.toJSON();
            assert.deepEqual(json.window, tab.window);
            assert.notStrictEqual(json.window, tab.window, 'a copy');
            assert.deepEqual(serializeTabForServer(tab).window, tab.window);
        });

        test('minimizeTab keeps the page and marks the window; focusing restores it', async function (assert) {
            const service = await this.boot();
            const events = [];
            service.on('window.minimized', (tab) => events.push(['min', tab.id]));
            service.on('window.restored', (tab) => events.push(['restore', tab.id]));
            const tab = service.activeTab;

            assert.true(service.minimizeTab(tab.id));
            assert.true(tab.window.minimized);
            assert.false(service.minimizeTab(tab.id), 'already minimized');
            assert.false(service.minimizeTab('nope'));
            assert.strictEqual(service.activeTab, tab, 'still the active tab');
            assert.deepEqual(this.router.transitions, [], 'the page stays');
            assert.true(this.cached().workspaces[0].tabs[0].window.minimized, 'cached at once');

            assert.strictEqual(service.restoreTab(tab.id), tab);
            assert.false(tab.window.minimized);
            assert.deepEqual(events, [
                ['min', tab.id],
                ['restore', tab.id],
            ]);
        });

        test('focusing a minimized background tab restores it and goes there', async function (assert) {
            const service = await this.boot();
            const first = service.activeTab;
            const other = service.openTab('/iam');
            await settled();
            service.minimizeTab(first.id);

            service.focusTab(first.id);
            await settled();
            assert.false(first.window.minimized);
            assert.strictEqual(service.activeTab, first);
            assert.strictEqual(this.router.currentURL, '/fleet-ops');
            assert.false(other.window.minimized);
        });

        test('another page in a minimized window restores it; a query change does not', async function (assert) {
            const service = await this.boot();
            const tab = service.activeTab;
            service.minimizeTab(tab.id);

            this.router.go('console.fleet-ops.index', '/fleet-ops?zoom=3', {}, { zoom: 3 });
            assert.true(tab.window.minimized, 'the map moved, same page');

            this.go('/fleet-ops/operations/orders');
            assert.false(tab.window.minimized);
            assert.strictEqual(tab.url, '/fleet-ops/operations/orders');
        });

        test('snapTab sets a zone, restores a minimized window and ignores no-ops', async function (assert) {
            const service = await this.boot();
            const tab = service.activeTab;
            const snapped = [];
            service.on('window.snapped', (snappedTab) => snapped.push(snappedTab.window.zone));

            assert.deepEqual(service.snapTab(tab.id, 'right-half'), { zone: 'right-half', minimized: false });
            assert.strictEqual(service.snapTab(tab.id, 'right-half'), tab.window, 'same zone: unchanged');
            service.minimizeTab(tab.id);
            assert.deepEqual(service.snapTab(tab.id, 'right-half'), { zone: 'right-half', minimized: false }, 'restores');
            assert.deepEqual(service.snapTab(tab.id, 'diagonal'), { zone: null, minimized: false }, 'unknown fills');
            assert.strictEqual(service.snapTab('nope', 'left-half'), null);
            assert.deepEqual(snapped, ['right-half', 'right-half', null]);
            assert.deepEqual(this.cached().workspaces[0].tabs[0].window, { zone: null, minimized: false });
        });
    });

    module('split view', function () {
        test('normalizeSplit keeps a path split and clamps its ratio', function (assert) {
            assert.strictEqual(DEFAULT_SPLIT_RATIO, 0.5);
            assert.deepEqual(SPLIT_RATIO_LIMITS, { min: 0.25, max: 0.75 });
            assert.deepEqual(SPLIT_FOCUS, ['main', 'split']);
            assert.strictEqual(normalizeSplit(null), null);
            assert.strictEqual(normalizeSplit('x'), null);
            assert.strictEqual(normalizeSplit({ url: 'fleet-ops' }), null, 'not a path');
            assert.strictEqual(normalizeSplit({ url: '//evil.example' }), null, 'protocol-relative');
            assert.deepEqual(normalizeSplit({ url: '/a' }), { url: '/a', title: null, ratio: 0.5, focus: 'main' });
            assert.deepEqual(normalizeSplit({ url: '/a', title: 'A', ratio: 0.9, focus: 'split' }), { url: '/a', title: 'A', ratio: 0.75, focus: 'split' });
            assert.strictEqual(normalizeSplit({ url: '/a', ratio: 0.1 }).ratio, 0.25);
            assert.strictEqual(normalizeSplit({ url: '/a', ratio: 'x' }).ratio, 0.5);
            assert.strictEqual(normalizeSplit({ url: '/a', ratio: 0.456 }).ratio, 0.46, 'two decimals');
            assert.strictEqual(normalizeSplit({ url: '/a', title: '', focus: 'nope' }).focus, 'main');
        });

        test('a tab reads, copies and serializes its split', function (assert) {
            const tab = new WorkspaceTab({ url: '/a', split: { url: '/b', title: 'B', ratio: 0.5 } });
            assert.deepEqual(tab.split, { url: '/b', title: 'B', ratio: 0.5, focus: 'main' });
            const json = tab.toJSON();
            assert.deepEqual(json.split, tab.split);
            assert.notStrictEqual(json.split, tab.split, 'a copy');
            assert.deepEqual(serializeTabForServer(tab).split, tab.split);
            assert.strictEqual(new WorkspaceTab({ url: '/a' }).toJSON().split, null);
        });

        test('openSplit shows a page beside the active tab', async function (assert) {
            const service = await this.boot();
            const opened = [];
            service.on('split.opened', (tab) => opened.push(tab));

            const split = service.openSplit('/iam', { title: 'IAM' });
            assert.deepEqual(split, { url: '/iam', title: 'IAM', ratio: 0.5, focus: 'split' });
            assert.strictEqual(service.activeTab.split, split);
            assert.deepEqual(opened, [service.activeTab]);
            assert.deepEqual(this.router.transitions, [], 'the tab stays on its page');
            assert.deepEqual(this.cached().workspaces[0].tabs[0].split, split, 'cached at once');

            service.updateSplit({ ratio: 0.4 });
            assert.strictEqual(service.openSplit('/storefront').ratio, 0.4, 'replacing a split keeps its ratio');
            assert.strictEqual(service.activeTab.split.title, null);
        });

        test('a registered split URL rewrite decides what a page opens as in a split', async function (assert) {
            const service = await this.boot();
            const unregister = service.registerSplitUrl((url) => (url.startsWith('/fleet-ops') ? '/fleet-ops?layout=table' : undefined));
            service.registerSplitUrl(() => {
                throw new Error('broken');
            });
            service.registerSplitUrl(() => 'not a path');

            assert.strictEqual(service.openSplit('/fleet-ops?layout=map').url, '/fleet-ops?layout=table');
            assert.strictEqual(service.splitUrlFor('/iam'), '/iam', 'other pages are left alone');
            unregister();
            assert.strictEqual(service.splitUrlFor('/fleet-ops'), '/fleet-ops');
            assert.strictEqual(typeof service.registerSplitUrl(null), 'function');
        });

        test('openSplit refuses without an active tab or a path', async function (assert) {
            const service = this.owner.lookup('service:workspace');
            assert.strictEqual(service.openSplit('/iam'), null, 'no tab yet');
            await this.boot();
            assert.strictEqual(service.openSplit('iam'), null);
            assert.strictEqual(service.openSplit(null), null);
            assert.strictEqual(service.activeTab.split, null);
        });

        test('updateSplit changes known keys and ignores the rest', async function (assert) {
            const service = await this.boot();
            assert.strictEqual(service.updateSplit({ ratio: 0.5 }), null, 'no split yet');

            service.openSplit('/iam');
            const before = service.activeTab.split;
            assert.strictEqual(service.updateSplit({ nope: 1, url: 'relative' }), before, 'nothing changed: same object');

            const after = service.updateSplit({ url: '/iam/users', title: 'Users', ratio: 0.3, focus: 'main' });
            assert.deepEqual(after, { url: '/iam/users', title: 'Users', ratio: 0.3, focus: 'main' });
            assert.strictEqual(service.updateSplit({ ratio: 2 }).ratio, 0.75);
            assert.strictEqual(service.updateSplit({ title: null }).title, null);
        });

        test('closeSplit drops the split', async function (assert) {
            const service = await this.boot();
            const closed = [];
            service.on('split.closed', (tab) => closed.push(tab));
            assert.false(service.closeSplit(), 'nothing to close');

            service.openSplit('/iam');
            assert.true(service.closeSplit());
            assert.strictEqual(service.activeTab.split, null);
            assert.deepEqual(closed, [service.activeTab]);
        });

        test('each tab keeps its own split', async function (assert) {
            const service = await this.boot();
            const first = service.activeTab;
            service.openSplit('/iam');
            const second = service.openTab('/storefront');
            this.go('/storefront');
            assert.strictEqual(second.split, null);
            service.focusTab(first.id);
            assert.strictEqual(service.activeTab.split.url, '/iam');
        });

        test('swapSplit trades the pages and moves the focus with them', async function (assert) {
            const service = await this.boot();
            assert.strictEqual(service.swapSplit(), null, 'no split');

            this.contextBar.crumbs = [{ label: 'Fleet-Ops' }];
            service.openSplit('/iam', { title: 'IAM', ratio: 0.55 });
            const tab = service.activeTab;

            const swapped = service.swapSplit();
            assert.deepEqual(swapped, { url: '/fleet-ops', title: 'Fleet-Ops', ratio: 0.55, focus: 'main' });
            assert.deepEqual(this.router.transitions, ['/iam']);
            assert.strictEqual(tab.url, '/iam', 'the tab follows the router');
            assert.strictEqual(tab.savedTitle, 'IAM');

            // The IAM page, now the main one, names itself.
            this.contextBar.crumbs = [{ label: 'IAM' }];
            service.updateSplit({ title: null });
            service.swapSplit();
            assert.strictEqual(tab.savedTitle, 'IAM', 'an untitled split leaves the name of the page being left');
            assert.strictEqual(tab.split.focus, 'split');
        });

        test('openSplitAsTab moves the split page into its own tab', async function (assert) {
            const service = await this.boot();
            assert.strictEqual(service.openSplitAsTab(), null);

            const first = service.activeTab;
            service.openSplit('/iam', { title: 'IAM' });
            const tab = service.openSplitAsTab();
            assert.strictEqual(first.split, null);
            assert.strictEqual(tab.url, '/iam');
            assert.strictEqual(tab.savedTitle, 'IAM');
            assert.strictEqual(service.activeTab, tab);

            service.focusTab(first.id);
            service.openSplit('/storefront');
            assert.strictEqual(service.openSplitAsTab().url, '/storefront', 'an untitled split opens too');
        });
    });

    module('home tab', function () {
        test('isHomeRoute: the home route and the routes within it, nothing before one is registered', async function (assert) {
            const service = await this.boot();
            assert.false(service.isHomeRoute('console.fleet-ops'));

            service.registerHome('console.fleet-ops', { within: 'console.fleet-ops.operations.orders' });
            assert.true(service.isHomeRoute('console.fleet-ops'));
            assert.true(service.isHomeRoute('console.fleet-ops.operations.orders'));
            assert.true(service.isHomeRoute('console.fleet-ops.operations.orders.index.details'));
            assert.false(service.isHomeRoute('console.fleet-ops.operations.ordersx'));
            assert.false(service.isHomeRoute('console.fleet-ops.management.drivers.index'));
            assert.false(service.isHomeRoute(null));
        });

        test('the tab on the home page becomes the home tab: first, pinned, never closed, moved or unpinned', async function (assert) {
            const service = await this.boot();
            const iam = service.openTab('/iam');
            const store = service.openTab('/storefront', { background: true });
            assert.notOk(service.tabs[0].isHome, 'none until one is registered');

            service.registerHome('console.fleet-ops', { title: 'Orders · Map' });
            const [home] = service.tabs;
            assert.strictEqual(home.url, '/fleet-ops', 'the tab already there');
            assert.true(home.isHome);
            assert.true(home.pinned);
            assert.strictEqual(service.tabs.length, 3, 'no second one');
            assert.strictEqual(service.homeUrl, '/fleet-ops');

            assert.false(service.closeTab(home.id));
            assert.true(service.pinTab(home.id, false));
            assert.true(home.pinned, 'stays pinned');
            assert.false(service.moveTab(home.id, 2));
            assert.true(service.moveTab(store.id, 0));
            assert.strictEqual(service.tabs[0], home, 'nothing goes before it');

            service.pinTab(iam.id, true);
            assert.deepEqual(
                service.tabs.map((tab) => tab.url),
                ['/fleet-ops', '/iam', '/storefront'],
                'a pinned tab goes after it'
            );
            assert.true(service.moveTab(iam.id, 0));
            assert.strictEqual(service.tabs[1], iam, 'a pinned tab stays after it too');
            service.pinTab(iam.id, false);
            assert.strictEqual(service.tabs[1], iam, 'unpinned, it goes after it');
        });

        test('isHomeLocation: the home routes, unless a query param the home page keeps is set otherwise', async function (assert) {
            const service = await this.boot();
            service.registerHome('console.fleet-ops', { within: 'console.fleet-ops.operations.orders', query: { layout: 'map' } });
            assert.true(service.isHomeLocation({ route: 'console.fleet-ops.operations.orders.index', query: {} }));
            assert.true(service.isHomeLocation({ route: 'console.fleet-ops.operations.orders.index', query: { layout: 'map', status: 'active' } }));
            assert.false(service.isHomeLocation({ route: 'console.fleet-ops.operations.orders.index', query: { layout: 'table' } }));
            assert.false(service.isHomeLocation({ route: 'console.iam.index', query: {} }));
            assert.false(service.isHomeLocation(null));
        });

        test('a page reached from the home tab opens in a tab of its own; the home page reached from another tab goes back home', async function (assert) {
            const service = await this.boot();
            this.router.routes['/fleet-ops/operations/orders?layout=table'] = { name: 'console.fleet-ops.operations.orders.index', query: { layout: 'table' } };
            this.router.routes['/fleet-ops/operations/orders?layout=map'] = { name: 'console.fleet-ops.operations.orders.index', query: { layout: 'map' } };
            service.registerHome('console.fleet-ops', { within: 'console.fleet-ops.operations.orders', query: { layout: 'map' } });
            const home = service.activeTab;
            assert.true(home.isHome);

            this.go('/fleet-ops/operations/orders?layout=map');
            assert.strictEqual(service.activeTab, home, 'its own page in another view of the map stays home');

            this.go('/fleet-ops/operations/orders?layout=table');
            const table = service.activeTab;
            assert.notStrictEqual(table, home, 'another view opens a tab of its own');
            assert.strictEqual(table.url, '/fleet-ops/operations/orders?layout=table');
            assert.strictEqual(home.url, '/fleet-ops/operations/orders?layout=map', 'the home tab keeps its page');
            assert.strictEqual(service.tabs.length, 2);

            this.go('/fleet-ops/operations/orders?layout=map');
            assert.strictEqual(service.activeTab, home, 'back to the map goes back to the home tab');
            assert.strictEqual(table.url, '/fleet-ops/operations/orders?layout=table', 'the other tab keeps its page');
            assert.strictEqual(service.tabs.length, 2, 'no second map');

            this.go('/fleet-ops/operations/orders?layout=table');
            assert.strictEqual(service.activeTab, table, 'the view again focuses its tab');

            service.focusTab(home.id);
            this.go('/iam');
            const iam = service.activeTab;
            assert.strictEqual(iam.url, '/iam', 'a link from home opens a tab too');
            assert.true(home.isHome);
            assert.strictEqual(service.tabs[0], home);
        });

        test('a record on the home page stays in the tab it is opened from', async function (assert) {
            const service = await this.boot();
            service.registerHome('console.fleet-ops', { within: 'console.fleet-ops.operations.orders' });
            const home = service.activeTab;

            this.go('/fleet-ops/operations/orders/o1');
            assert.strictEqual(service.activeTab, home, 'an order over the map stays home');
            assert.strictEqual(home.url, '/fleet-ops/operations/orders/o1');

            const iam = service.openTab('/iam');
            this.go('/fleet-ops/operations/orders/o1');
            assert.strictEqual(service.activeTab, iam, 'from another tab, a record is not pulled into the home tab');
        });

        test('closing the last other tab comes back home', async function (assert) {
            const service = await this.boot();
            service.registerHome('console.fleet-ops');
            const iam = service.openTab('/iam');
            assert.strictEqual(service.activeTab, iam);

            service.closeTab(iam.id);
            assert.true(service.activeTab.isHome);
            assert.strictEqual(this.router.currentURL, '/fleet-ops');
        });

        test('a workspace with no tab on the home page gets one, first', async function (assert) {
            this.router.currentRouteName = 'console.iam.index';
            this.router.currentURL = '/iam';
            this.router.currentRoute = routeInfo('console.iam.index');
            const service = await this.boot();
            const opened = [];
            service.on('tab.opened', (tab) => opened.push(tab.url));

            service.registerHome('console.fleet-ops', { title: 'Orders · Map' });
            assert.deepEqual(
                service.tabs.map((tab) => tab.url),
                ['/fleet-ops', '/iam']
            );
            assert.strictEqual(service.tabs[0].title, 'Orders · Map');
            assert.deepEqual(opened, ['/fleet-ops']);

            const other = service.createWorkspace('Other');
            assert.deepEqual(
                other.tabs.map((tab) => tab.url),
                ['/fleet-ops'],
                'a new workspace starts with it'
            );
        });

        test('registered before the workspaces come from the server, each gets it', async function (assert) {
            this.fetch.getResponse = { workspaces: [serverWorkspace('ws-1', 'One', [tabJSON('t1', '/iam', { route: 'console.iam.index' })], { is_default: true, is_active: true })] };
            this.service = this.owner.lookup('service:workspace');
            this.service.syncDelay = 5;
            this.service.registerHome('console.fleet-ops');
            await this.service.restore();
            await settled();

            assert.deepEqual(
                this.service.tabs.map((tab) => tab.url),
                ['/fleet-ops', '/iam']
            );
            assert.true(this.service.tabs[0].isHome);
        });

        test('a home page with records: a pinned first tab on one of its routes is the home tab', async function (assert) {
            const service = await this.boot();
            const order = service.openTab('/fleet-ops/operations/orders/o1', { background: true });
            service.closeTab(service.tabs[0].id);
            service.registerHome('console.fleet-ops.operations.orders', { within: 'console.fleet-ops.operations.orders' });
            assert.strictEqual(service.tabs[0], order, 'the tab on its record, not a new one');
            assert.true(order.isHome);
        });

        test('no route, or one with no URL, makes no home tab', async function (assert) {
            const service = await this.boot();
            service.registerHome(null);
            assert.strictEqual(service.homeUrl, null);
            assert.false(service.isHomeTab(service.tabs[0]));
            assert.false(service.isHomeTab(null));

            service.registerHome('console.broken');
            assert.strictEqual(service.homeUrl, null);
            assert.notOk(service.tabs[0].pinned);
            assert.false(service.isHomeTab(new WorkspaceTab({ url: '/fleet-ops' }, service)), 'a tab in no workspace');
        });
    });

    module('switching tabs', function () {
        test('the page on screen keeps its tab until the next has arrived', async function (assert) {
            const service = await this.boot();
            const home = service.activeTab;
            const iam = service.openTab('/iam', { background: true });
            const target = this.router.routes['/iam'];
            delete this.router.routes['/iam'];

            service.focusTab(iam.id);
            assert.strictEqual(service.activeTab, iam, 'the taskbar follows the click');
            assert.strictEqual(service.shownTab, home, 'the window still shows the page on screen');
            assert.true(service.isSwitching);
            assert.true(iam.isLoading, 'its taskbar tab says so');
            assert.false(home.isLoading);

            this.router.routes['/iam'] = target;
            this.go('/iam');
            assert.strictEqual(service.shownTab, iam);
            assert.false(service.isSwitching);
            assert.false(iam.isLoading);
            assert.false(new WorkspaceTab({ url: '/x' }).isLoading, 'a tab with no service');
        });

        test('a tab switch that fails leaves the page on screen', async function (assert) {
            const service = await this.boot();
            const home = service.activeTab;
            const iam = service.openTab('/iam', { background: true });
            const store = service.openTab('/storefront', { background: true });

            this.router.rejectNextTransition = true;
            service.focusTab(iam.id);
            await settled();
            assert.false(service.isSwitching);
            assert.strictEqual(service.shownTab, home);

            this.router.failNextTransition = true;
            service.focusTab(store.id);
            assert.false(service.isSwitching);
            assert.strictEqual(service.shownTab, home);
        });

        test('going back to a tab shows what it loaded, refreshed behind; anything else asks the server', async function (assert) {
            const service = await this.boot();
            const home = service.activeTab;
            const iam = service.openTab('/iam');
            const first = await this.store.query('driver', { page: 1, sort: 'name' });
            await settled();

            service.focusTab(home.id);
            const target = this.router.routes['/iam'];
            delete this.router.routes['/iam'];
            service.focusTab(iam.id);

            const again = await this.store.query('driver', { sort: 'name', page: 1 });
            assert.strictEqual(again, first, 'the same records, at once');
            assert.strictEqual(first.updates, 1, 'refreshed behind');
            assert.strictEqual(this.store.asked.length, 1, 'no second request');

            const other = await this.store.query('driver', { page: 2, sort: 'name' });
            assert.notStrictEqual(other, first, 'another query goes to the server');

            this.router.routes['/iam'] = target;
            this.go('/iam');
            const outside = await this.store.query('driver', { page: 1, sort: 'name' });
            assert.notStrictEqual(outside, first, 'outside a tab switch, the server');
            assert.strictEqual(this.store.asked.length, 3);
        });

        test('kept records go with their tab, when destroyed, and past the limit', async function (assert) {
            const service = await this.boot();
            const home = service.activeTab;
            const iam = service.openTab('/iam');
            const kept = await this.store.query('driver', {});
            await settled();

            const back = () => {
                service.focusTab(home.id);
                delete this.router.routes['/iam'];
                service.focusTab(iam.id);
            };

            back();
            kept.isDestroyed = true;
            assert.notStrictEqual(await this.store.query('driver', {}), kept, 'a destroyed array is not reused');

            this.router.routes['/iam'] = { name: 'console.iam.index' };
            this.go('/iam');
            const fresh = await this.store.query('driver', {});
            for (let i = 0; i < MAX_KEPT_QUERIES; i++) {
                await this.store.query('vehicle', { page: i });
            }
            await settled();
            back();
            assert.notStrictEqual(await this.store.query('driver', {}), fresh, 'the oldest went past the limit');

            this.router.routes['/iam'] = { name: 'console.iam.index' };
            this.go('/iam');
            const last = await this.store.query('vehicle', { page: MAX_KEPT_QUERIES - 1 });
            await settled();
            service.closeTab(iam.id);
            const reopened = service.openTab('/iam');
            assert.notStrictEqual(reopened, iam);
            assert.strictEqual(this.store.asked.filter(([, params]) => params?.page === MAX_KEPT_QUERIES - 1).length, 2, 'asked twice so far');
            assert.ok(last);
        });

        test('nothing kept for an answer that is not records, or with no tab', async function (assert) {
            const service = await this.boot();
            this.store.answer = null;
            await this.store.query('driver', {});
            service.activeWorkspace.activeTabId = null;
            this.store.answer = undefined;
            const records = await this.store.query('driver', {});
            assert.ok(records, 'answered as ever');
        });

        test('an evicted tab takes its kept records with it', async function (assert) {
            const service = await this.boot();
            for (let i = 1; i < MAX_TABS; i++) {
                service.openTab(`/page/${i}`, { background: true }).openedAt = i;
            }
            service.openTab('/page/new', { background: true });
            assert.strictEqual(service.tabs.length, MAX_TABS);
        });

        test('the same key for the same query, whatever the order', function (assert) {
            assert.strictEqual(stableKey({ b: 1, a: [1, { d: 2, c: undefined }] }), stableKey({ a: [1, { d: 2 }], b: 1 }));
            assert.strictEqual(stableKey(undefined), 'null');
        });
    });

    module('local cache', function (hooks) {
        hooks.beforeEach(function () {
            // window.localStorage is swapped for a recording wrapper around the real one.
            const real = window.localStorage;
            const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
            const writes = (this.writes = []);
            this.failWrites = false;
            const recording = {
                getItem: (key) => real.getItem(key),
                setItem: (key, value) => {
                    if (this.failWrites && key.startsWith(CACHE_STORAGE_PREFIX)) {
                        throw new Error('QuotaExceededError');
                    }
                    if (key.startsWith(CACHE_STORAGE_PREFIX)) {
                        writes.push(key);
                    }
                    return real.setItem(key, value);
                },
                removeItem: (key) => real.removeItem(key),
                clear: () => real.clear(),
            };
            Object.defineProperty(window, 'localStorage', { configurable: true, get: () => recording });
            this.restoreSetItem = () => Object.defineProperty(window, 'localStorage', descriptor);
        });

        hooks.afterEach(function () {
            this.restoreSetItem();
        });

        test('it is its own localStorage entry for the user and company, not the shared app cache', async function (assert) {
            const service = await this.boot();
            service.flushCache();

            assert.ok(window.localStorage.getItem(STORAGE_KEY), 'fleetbase:workspaces:<user>:<company>');
            assert.strictEqual(this.cache.get(CACHE_KEY), null, 'nothing in app-cache');
        });

        test('a burst of changes is one write, CACHE_WRITE_DELAY after the last', async function (assert) {
            this.fetch.getError = new Error('offline');
            const service = await this.boot();
            this.writes.length = 0;

            service.openTab('/iam', { background: true });
            service.openTab('/storefront', { background: true });
            service.moveTab(service.tabs[2].id, 0);
            assert.deepEqual(this.writes, [], 'nothing written yet');

            await settled();
            assert.deepEqual(this.writes, [STORAGE_KEY], 'one write for the burst');
            assert.strictEqual(JSON.parse(window.localStorage.getItem(STORAGE_KEY)).workspaces[0].tabs.length, 3);
        });

        test('flushCache with nothing pending writes nothing', async function (assert) {
            const service = await this.boot();
            await settled();
            this.writes.length = 0;

            service.flushCache();
            assert.deepEqual(this.writes, []);
        });

        test('a pending write is flushed when the page is hidden or unloaded', async function (assert) {
            this.fetch.getError = new Error('offline');
            const service = await this.boot();

            service.openTab('/iam', { background: true });
            this.writes.length = 0;
            window.dispatchEvent(new Event('pagehide'));
            assert.deepEqual(this.writes, [STORAGE_KEY], 'pagehide writes at once');

            service.openTab('/storefront', { background: true });
            this.writes.length = 0;
            Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
            try {
                document.dispatchEvent(new Event('visibilitychange'));
                assert.deepEqual(this.writes, [], 'becoming visible does not');

                Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
                document.dispatchEvent(new Event('visibilitychange'));
                assert.deepEqual(this.writes, [STORAGE_KEY], 'becoming hidden does');
            } finally {
                delete document.visibilityState;
            }
            assert.strictEqual(JSON.parse(window.localStorage.getItem(STORAGE_KEY)).workspaces[0].tabs.length, 3);
        });

        test('destroying the service writes a pending change and stops listening', async function (assert) {
            this.fetch.getError = new Error('offline');
            const service = await this.boot();
            service.openTab('/iam', { background: true });
            this.writes.length = 0;

            run(() => service.destroy());
            assert.deepEqual(this.writes, [STORAGE_KEY]);

            this.writes.length = 0;
            window.dispatchEvent(new Event('pagehide'));
            assert.deepEqual(this.writes, [], 'no listener left');
        });

        test('a change of user or company with a write pending finishes the old entry first', async function (assert) {
            this.fetch.getError = new Error('offline');
            const service = await this.boot();
            service.openTab('/iam', { background: true });
            this.writes.length = 0;

            this.cache.cachePrefix = 'user-1:company-2:';
            service.openTab('/storefront', { background: true });
            assert.deepEqual(this.writes, [STORAGE_KEY], 'the old entry is written at once');

            await settled();
            assert.deepEqual(this.writes, [STORAGE_KEY, 'fleetbase:workspaces:user-1:company-2']);
            window.localStorage.removeItem('fleetbase:workspaces:user-1:company-2');
        });

        test('a copy left in the shared app cache is moved to the entry and removed there', async function (assert) {
            this.cache.set(CACHE_KEY, { activeWorkspaceId: 'w1', workspaces: [{ id: 'w1', name: 'Legacy', isDefault: true, activeTabId: 'a', tabs: [tabJSON('a', '/fleet-ops')] }] });
            this.fetch.getError = new Error('offline');

            const service = await this.boot();

            assert.strictEqual(service.activeWorkspace.name, 'Legacy', 'the old copy is used');
            assert.strictEqual(this.cache.get(CACHE_KEY), null, 'and removed from app-cache');
            assert.strictEqual(JSON.parse(window.localStorage.getItem(STORAGE_KEY)).workspaces[0].name, 'Legacy');
        });

        test('a migration that cannot write or remove still uses the old copy', async function (assert) {
            this.cache.set(CACHE_KEY, { workspaces: [{ id: 'w1', name: 'Legacy', isDefault: true, activeTabId: 'a', tabs: [tabJSON('a', '/fleet-ops')] }] });
            this.cache.throwOnSet = true;
            this.fetch.getError = new Error('offline');
            const restore = breakStorage({ reads: false });

            try {
                const service = await this.boot();
                assert.strictEqual(service.activeWorkspace.name, 'Legacy');
            } finally {
                restore();
            }
        });
    });

    module('local cache writes that fail', function (hooks) {
        hooks.beforeEach(function () {
            const real = window.localStorage;
            const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
            const failing = {
                getItem: (key) => real.getItem(key),
                setItem: (key, value) => {
                    if (key.startsWith(CACHE_STORAGE_PREFIX)) {
                        throw new Error('QuotaExceededError');
                    }
                    return real.setItem(key, value);
                },
                removeItem: (key) => real.removeItem(key),
                clear: () => real.clear(),
            };
            Object.defineProperty(window, 'localStorage', { configurable: true, get: () => failing });
            this.restoreStorage = () => Object.defineProperty(window, 'localStorage', descriptor);
        });

        hooks.afterEach(function () {
            this.restoreStorage();
        });

        test('a full local storage keeps the tabs and still syncs them to the server', async function (assert) {
            const service = await this.boot();
            const tab = service.openTab('/iam', { background: true });

            service.flushCache();
            await settled();

            assert.true(service.tabs.includes(tab), 'the tab stays open');
            assert.strictEqual(window.localStorage.getItem(STORAGE_KEY), null, 'nothing was written');
            assert.ok(this.fetch.calls.length > 0, 'the server copy is still written');
        });

        test('a legacy copy that cannot be moved is still used, and removed from the app cache', async function (assert) {
            this.cache.set(CACHE_KEY, { workspaces: [{ id: 'w1', name: 'Legacy', isDefault: true, activeTabId: 'a', tabs: [tabJSON('a', '/fleet-ops')] }] });
            this.fetch.getError = new Error('offline');

            const service = await this.boot();

            assert.strictEqual(service.activeWorkspace.name, 'Legacy');
            assert.strictEqual(this.cache.get(CACHE_KEY), null);
            assert.strictEqual(window.localStorage.getItem(STORAGE_KEY), null);
        });
    });

    module('the rest of the workspace', function () {
        test('a tab with no service is not a home tab', function (assert) {
            assert.false(new WorkspaceTab({ url: '/fleet-ops', pinned: true }).isHome);
        });

        test('before any page arrives, the tab on screen is the active one', function (assert) {
            const service = this.owner.lookup('service:workspace');
            assert.strictEqual(service.shownTabId, null);
            assert.strictEqual(service.shownTab, service.activeTab);
        });

        test('a home route the router cannot give a URL for has no home URL', async function (assert) {
            const service = await this.boot();
            service.registerHome('console.fleet-ops');
            this.router.urlFor = () => undefined;

            assert.strictEqual(service.homeUrl, null);
        });

        test('a home location without a query is the home page', async function (assert) {
            const service = await this.boot();
            service.registerHome('console.fleet-ops', { query: { layout: 'map' } });

            assert.true(service.isHomeLocation({ route: 'console.fleet-ops' }));
        });

        test('a pinned first tab with no page is not taken for the home tab', async function (assert) {
            const blank = tabJSON('x', null, { route: null, pinned: true });
            const iam = tabJSON('a', '/iam', { route: 'console.iam.index' });
            this.fetch.getResponse = [serverWorkspace('w1', 'Main', [blank, iam], { is_default: true, is_active: true, active_tab_id: 'a' })];
            const service = await this.boot();
            assert.strictEqual(service.tabs[0].id, 'x');

            service.registerHome('console.fleet-ops');

            const [home] = service.tabs;
            assert.notStrictEqual(home.id, 'x', 'another tab became home');
            assert.strictEqual(home.url, '/fleet-ops');
            assert.true(home.isHome);
            assert.false(service.getTab('x').isHome, 'the blank tab is kept, not home');
        });

        test('a record window that cannot open is nothing', async function (assert) {
            const service = await this.boot();
            assert.strictEqual(service.openRecordWindow(null), null);
        });

        test('a record window with no list open docks by going to the record', async function (assert) {
            this.router.routes['/fleet-ops/management/drivers/d1'] = { name: 'console.fleet-ops.management.drivers.index.details.index', params: { public_id: 'd1' } };
            const service = await this.boot();
            this.go('/iam');
            const iam = service.activeTab;

            const tab = service.openRecordWindow('/fleet-ops/management/drivers/d1');
            assert.deepEqual(tab.window, { zone: 'right-third', minimized: false, record: true }, 'snapped to the right third by default');

            assert.true(service.dockRecordWindow(tab.id));
            assert.notOk(service.getTab(tab.id), 'the record window closes');
            assert.deepEqual(this.router.transitions.slice(-1), ['/fleet-ops/management/drivers/d1'], 'it goes to the record');
            assert.strictEqual(service.activeTab, iam, 'in the tab the focus landed on');
            assert.strictEqual(iam.url, '/fleet-ops/management/drivers/d1');
        });

        test('a split rewrite that is not a function unregisters as nothing', async function (assert) {
            const service = await this.boot();
            const unregister = service.registerSplitUrl('nope');
            assert.strictEqual(unregister(), undefined);
        });

        test('updateSplit with no changes leaves the split as it is', async function (assert) {
            const service = await this.boot();
            service.openSplit('/iam');
            const split = service.activeTab.split;

            assert.strictEqual(service.updateSplit(), split);
        });

        test('a record opened with a tab that has no route open beside it gets a window of its own', async function (assert) {
            const RECORD = 'console.fleet-ops.management.drivers.index.details.index';
            this.router.currentRouteName = RECORD;
            this.router.currentURL = '/fleet-ops/management/drivers/d1';
            this.router.currentRoute = routeInfo(RECORD, { public_id: 'd1' });
            const blank = tabJSON('x', '/somewhere', { route: null });
            this.fetch.getResponse = [serverWorkspace('w1', 'Main', [tabJSON('a', '/iam', { route: 'console.iam.index' }), blank], { is_default: true, is_active: true })];

            const service = await this.boot();

            assert.strictEqual(service.tabs.length, 3, 'neither tab is its list');
            assert.strictEqual(service.activeTab.url, '/fleet-ops/management/drivers/d1');
            assert.deepEqual(service.activeTab.window, { zone: null, minimized: false });
        });

        test('a store without query is left alone', async function (assert) {
            this.owner.unregister('service:store');
            this.owner.register('service:store', class extends Service {});

            const service = await this.boot();
            assert.ok(service.activeTab, 'the workspace restores');
            assert.strictEqual(this.owner.lookup('service:store').query, undefined, 'nothing installed');
        });

        test('a kept query whose refresh fails is still shown', async function (assert) {
            const service = await this.boot();
            const home = service.activeTab;
            const iam = service.openTab('/iam');
            let refreshes = 0;
            this.store.answer = {
                update: () => {
                    refreshes++;
                    return Promise.reject(new Error('offline'));
                },
            };
            const first = await this.store.query('driver', {});
            await settled();

            service.focusTab(home.id);
            delete this.router.routes['/iam'];
            service.focusTab(iam.id);

            assert.strictEqual(await this.store.query('driver', {}), first, 'the kept records');
            await settled();
            assert.strictEqual(refreshes, 1, 'refreshed, and the failure swallowed');
        });

        test('a query that fails is not kept, and fails as before', async function (assert) {
            await this.boot();
            this.store.error = new Error('offline');
            await assert.rejects(this.store.query('driver', {}), /offline/);
            await settled();

            this.store.error = null;
            assert.ok(await this.store.query('driver', {}), 'asked again');
            assert.strictEqual(this.store.asked.length, 2);
        });

        test('closing a tab forgets only its own kept queries', async function (assert) {
            const service = await this.boot();
            const home = service.activeTab;
            const kept = await this.store.query('vehicle', {});
            const iam = service.openTab('/iam');
            await this.store.query('driver', {});
            await settled();

            service.closeTab(iam.id);
            service.openTab('/storefront');
            const target = this.router.routes['/fleet-ops'];
            delete this.router.routes['/fleet-ops'];
            service.focusTab(home.id);

            assert.strictEqual(await this.store.query('vehicle', {}), kept, "the home tab's records are still kept");
            this.router.routes['/fleet-ops'] = target;
        });

        test('a switch that fails after another tab was chosen leaves the newer switch alone', async function (assert) {
            const service = await this.boot();
            const iam = service.openTab('/iam', { background: true });
            const store = service.openTab('/storefront', { background: true });
            delete this.router.routes['/storefront'];

            this.router.rejectNextTransition = true;
            service.focusTab(iam.id);
            service.focusTab(store.id);
            await settled();

            assert.strictEqual(service.switchingToId, store.id, 'still on its way to the newer tab');
        });

        test('a parked page whose transition fails, or throws, does not reopen', async function (assert) {
            const service = await this.boot();
            service.parkPanel({ id: 'sheet:o1', title: 'o1', url: '/fleet-ops/operations/orders/o1' });
            this.router.rejectNextTransition = true;
            const descriptor = await service.unparkPanel('sheet:o1');
            assert.strictEqual(descriptor.id, 'sheet:o1', 'a rejected transition is the router’s to report');

            service.parkPanel({ id: 'sheet:o2', title: 'o2', url: '/fleet-ops/operations/orders/o2' });
            this.router.failNextTransition = true;
            assert.strictEqual(await service.unparkPanel('sheet:o2'), null, 'a thrown one reopens nothing');
        });
    });

    module('sync skips what the server has', function () {
        test('a reload that only re-adopts the page the server has open sends nothing', async function (assert) {
            const tab = tabJSON('a', '/fleet-ops', { route: 'console.fleet-ops.index', title: 'Fleet-Ops', module: 'Fleet-Ops', color: 'blue' });
            this.fetch.getResponse = { workspaces: [serverWorkspace('w1', 'Main', [tab], { is_default: true, is_active: true, active_tab_id: 'a' })] };

            const service = await this.boot();
            await service.flush();

            assert.strictEqual(service.activeTab.id, 'a');
            assert.deepEqual(this.fetch.of('put'), [], 'no PUT tabs: the body matches the server');
            assert.deepEqual(this.fetch.of('patch'), [], 'no PATCH activate: the server has it active');
        });

        test('an unchanged body is not sent again after a sync', async function (assert) {
            const service = await this.boot();
            await service.flush();
            const puts = this.fetch.of('put').length;

            service.updateTab(service.activeTab.id, {});
            await service.flush();
            assert.strictEqual(this.fetch.of('put').length, puts, 'nothing new to send');

            service.updateTab(service.activeTab.id, { badge: '3' });
            await service.flush();
            assert.strictEqual(this.fetch.of('put').length, puts + 1, 'a real change is');
        });

        test('only the first sync after a restore trusts the server’s active workspace', async function (assert) {
            this.fetch.getResponse = {
                workspaces: [serverWorkspace('w1', 'Main', [tabJSON('a', '/fleet-ops')], { is_default: true, is_active: true }), serverWorkspace('w2', 'Ops', [tabJSON('b', '/iam')])],
            };
            const service = await this.boot();
            await service.flush();
            assert.deepEqual(this.fetch.of('patch'), [], 'already active on the server');

            service.switchWorkspace('w2');
            await service.flush();
            service.switchWorkspace('w1');
            await service.flush();
            assert.deepEqual(
                this.fetch.of('patch').map(([, path]) => path),
                ['workspaces/w2/activate', 'workspaces/w1/activate'],
                'switching back is sent: another device may have activated another one since'
            );
        });
    });
});
