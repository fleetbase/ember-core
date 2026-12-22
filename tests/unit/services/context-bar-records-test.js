import { module, test } from 'qunit';
import { setupTest } from 'dummy/tests/helpers';
import Service from '@ember/service';
import Evented from '@ember/object/evented';
import { tracked } from '@glimmer/tracking';
import { recordLabel } from '@fleetbase/ember-core/services/context-bar';

/**
 * The context bar's default crumbs for record pages (details, edit, new), the
 * crumbs of virtual extension routes (named by their menu item), the titles of
 * menu-panel pages, and scope crumbs an engine registers beneath its route.
 */
class RouterStub extends Service.extend(Evented) {
    @tracked currentRoute = null;
}

class UniverseStub extends Service {
    headerMenuItems = [];
    registryService = { registries: new Map() };
}

/** Build a RouteInfo-like chain from route infos (`{ name, params?, attributes?, queryParams? }`), returning the leaf. */
function chain(...infos) {
    let parent = null;
    for (const info of infos) {
        parent = { params: {}, ...info, parent };
    }
    return parent;
}

module('Unit | Service | context-bar | records, virtual routes and scopes', function (hooks) {
    setupTest(hooks);

    hooks.beforeEach(function () {
        this.owner.register('service:router', RouterStub);
        this.owner.register('service:universe', UniverseStub);
        this.router = this.owner.lookup('service:router');
        this.universe = this.owner.lookup('service:universe');
        this.service = this.owner.lookup('service:context-bar');
        this.registries = (entries) => {
            this.universe.registryService = { registries: new Map(entries) };
        };
    });

    module('recordLabel', function () {
        test('anything but a single record has no label', function (assert) {
            assert.strictEqual(recordLabel(null), null);
            assert.strictEqual(recordLabel(undefined), null);
            assert.strictEqual(recordLabel('vehicle'), null);
            assert.strictEqual(recordLabel(42), null);
            assert.strictEqual(recordLabel([{ name: 'A' }]), null);
        });

        test('the first of name, display name, title, public id, internal id that has text', function (assert) {
            assert.strictEqual(recordLabel({ name: '  Truck 7  ', public_id: 'vehicle_1' }), 'Truck 7');
            assert.strictEqual(recordLabel({ name: '   ', display_name: 'Jane Doe' }), 'Jane Doe', 'a blank name is skipped');
            assert.strictEqual(recordLabel({ name: null, title: 'Fuel report' }), 'Fuel report');
            assert.strictEqual(recordLabel({ name: { first: 'x' }, public_id: 'order_9' }), 'order_9', 'a non-string, non-number value is skipped');
            assert.strictEqual(recordLabel({ internal_id: 1042 }), '1042', 'a number is a label');
            assert.strictEqual(recordLabel({ id: 'x', status: 'active' }), null, 'nothing to name it by');
        });

        test('a model is read through its get()', function (assert) {
            const values = { name: '', public_id: 'driver_3' };
            const model = { name: 'not read directly', get: (key) => values[key] };
            assert.strictEqual(recordLabel(model), 'driver_3');
        });
    });

    module('record routes', function () {
        test('a details route is named by its record, and the pages beneath it title their tab with it', function (assert) {
            this.router.currentRoute = chain(
                { name: 'console' },
                { name: 'console.fleet-ops' },
                { name: 'console.fleet-ops.vehicles' },
                { name: 'console.fleet-ops.vehicles.details', params: { id: 'v1' }, attributes: { name: 'DEV-123' } },
                { name: 'console.fleet-ops.vehicles.details.sensors' }
            );

            assert.deepEqual(this.service.crumbs, [
                { label: 'Fleet Ops', route: 'console.fleet-ops' },
                { label: 'Vehicles', route: 'console.fleet-ops.vehicles' },
                { label: 'DEV-123', route: 'console.fleet-ops.vehicles.details', models: ['v1'] },
                { label: 'Sensors', route: 'console.fleet-ops.vehicles.details.sensors', models: ['v1'], tabTitle: 'DEV-123' },
            ]);
        });

        test('a record within a record passes the outer tab title down', function (assert) {
            this.router.currentRoute = chain(
                { name: 'console.fleet-ops.vehicles.details', params: { id: 'v1' }, attributes: { name: 'DEV-123' } },
                { name: 'console.fleet-ops.vehicles.details.trips.edit', params: { trip: 't1' }, attributes: { public_id: 'trip_9' } },
                { name: 'console.fleet-ops.vehicles.details.trips.edit.stops' }
            );

            const crumbs = this.service.crumbs;
            assert.strictEqual(crumbs[1].label, 'trip_9');
            assert.strictEqual(crumbs[1].tabTitle, 'DEV-123');
            assert.strictEqual(crumbs[2].tabTitle, 'DEV-123', 'the inner record keeps the outer record as its tab title');
        });

        test('a details route whose model has no name falls back to its segment and names no tabs', function (assert) {
            this.router.currentRoute = chain({ name: 'console.fleet-ops.vehicles.details', attributes: { status: 'active' } }, { name: 'console.fleet-ops.vehicles.details.sensors' });

            assert.deepEqual(this.service.crumbs, [
                { label: 'Details', route: 'console.fleet-ops.vehicles.details' },
                { label: 'Sensors', route: 'console.fleet-ops.vehicles.details.sensors' },
            ]);
        });

        test('a details route a menu item titles keeps that title and names no tabs', function (assert) {
            this.universe.headerMenuItems = [{ route: 'console.settings.edit', title: 'Settings' }];
            this.router.currentRoute = chain({ name: 'console.settings.edit', attributes: { name: 'Acme' } }, { name: 'console.settings.edit.billing' });

            assert.deepEqual(this.service.crumbs, [
                { label: 'Settings', route: 'console.settings.edit' },
                { label: 'Billing', route: 'console.settings.edit.billing' },
            ]);
        });

        test('a create route reads "New" plus the singular of the list above it', function (assert) {
            this.router.currentRoute = chain({ name: 'console.fleet-ops.fuel-reports' }, { name: 'console.fleet-ops.fuel-reports.new' });
            assert.deepEqual(this.service.crumbs[1], { label: 'New Fuel Report', route: 'console.fleet-ops.fuel-reports.new' });

            this.router.currentRoute = chain({ name: 'console.fleet-ops.vehicles' }, { name: 'console.fleet-ops.vehicles.new' });
            assert.strictEqual(this.service.crumbs[1].label, 'New Vehicle');
        });

        test('a create route with no list label above it reads "New"', function (assert) {
            this.router.currentRoute = chain({ name: 'console.new' });
            assert.deepEqual(this.service.crumbs, [{ label: 'New', route: 'console.new' }]);

            this.universe.headerMenuItems = [{ route: 'console.places', title: 7 }];
            this.router.currentRoute = chain({ name: 'console.places' }, { name: 'console.places.new' });
            assert.strictEqual(this.service.crumbs[1].label, 'New', 'a label that is not text is not singularised');
        });
    });

    module('virtual routes', function (hooks) {
        hooks.beforeEach(function () {
            this.registries([
                ['broken', null],
                ['empty', {}],
                [
                    'console:admin',
                    {
                        'menu-item': [
                            null,
                            { slug: 'other', title: 'Other' },
                            { slug: 'reports', title: '' },
                            { slug: 'reports', title: 'Reports shortcut', _isShortcut: true },
                            { slug: 'reports', title: 'Reports', view: 'overview' },
                            { slug: 'reports', title: 'Report schedules', view: 'schedules' },
                        ],
                    },
                ],
            ]);
        });

        test('a virtual route is named by the first menu item with its slug', function (assert) {
            this.router.currentRoute = chain({ name: 'console.admin.virtual', params: { slug: 'reports' } });
            assert.deepEqual(this.service.crumbs, [{ label: 'Reports', route: 'console.admin.virtual', models: ['reports'] }]);
        });

        test('with a view, by the item showing that view', function (assert) {
            this.router.currentRoute = chain({ name: 'console.admin.virtual', params: { slug: 'reports' }, queryParams: { view: 'schedules' } });
            assert.strictEqual(this.service.crumbs[0].label, 'Report schedules');
        });

        test('with a view no item shows, by the first item with its slug', function (assert) {
            this.router.currentRoute = chain({ name: 'console.admin.virtual', params: { slug: 'reports' }, queryParams: { view: 'archive' } });
            assert.strictEqual(this.service.crumbs[0].label, 'Reports');
        });

        test('a slug no item has falls back to the route segment', function (assert) {
            this.router.currentRoute = chain({ name: 'console.virtual', params: { slug: 'missing' } });
            assert.strictEqual(this.service.crumbs[0].label, 'Virtual');

            this.router.currentRoute = chain({ name: 'console.virtual', params: { slug: 'missing' }, queryParams: { view: 'x' } });
            assert.strictEqual(this.service.crumbs[0].label, 'Virtual', 'nor with a view');
        });

        test('a virtual route without a slug, or without registries, falls back to the route segment', function (assert) {
            this.router.currentRoute = chain({ name: 'console.virtual' });
            assert.strictEqual(this.service.crumbs[0].label, 'Virtual');

            this.universe.registryService = undefined;
            this.router.currentRoute = chain({ name: 'console.virtual', params: { slug: 'reports' } });
            assert.strictEqual(this.service.crumbs[0].label, 'Virtual');
        });
    });

    module('menu panels', function () {
        test("a page in a module's menu panel is named by its panel item", function (assert) {
            this.registries([
                ['engine:fleet-ops', { 'menu-panel': [null, { title: 'No items' }, { items: [{ route: 'console.fleet-ops.settings.navigator', title: 'Navigator App' }] }] }],
                ['broken', null],
            ]);
            this.router.currentRoute = chain({ name: 'console.fleet-ops.settings.navigator' });

            assert.deepEqual(this.service.crumbs, [{ label: 'Navigator App', route: 'console.fleet-ops.settings.navigator' }]);
        });
    });

    module('scopes', function () {
        test("a scope adds its crumb after its route's crumb", function (assert) {
            this.service.registerScope('console.storefront', () => ({ label: 'Fleetbase Market', menu: [] }));
            this.router.currentRoute = chain({ name: 'console.storefront' }, { name: 'console.storefront.products' });

            assert.deepEqual(this.service.crumbs, [
                { label: 'Storefront', route: 'console.storefront' },
                { label: 'Fleetbase Market', menu: [] },
                { label: 'Products', route: 'console.storefront.products' },
            ]);
        });

        test('registering a route again replaces its scope; the remover removes only its own', function (assert) {
            const removeFirst = this.service.registerScope('console.storefront', () => 'First store');
            this.service.registerScope('console.storefront', () => 'Second store');
            const removeOther = this.service.registerScope('console.ledger', () => 'Book');
            this.router.currentRoute = chain({ name: 'console.storefront' });

            assert.deepEqual(this.service.crumbs[1], { label: 'Second store' });

            removeFirst();
            assert.deepEqual(this.service.crumbs[1], { label: 'Second store' }, 'the replaced scope is already gone');

            removeOther();
            assert.strictEqual(this.service._scopes.length, 1);
        });

        test('a scope that gives nothing, or throws, adds no crumb', function (assert) {
            this.router.currentRoute = chain({ name: 'console.storefront' });

            const remove = this.service.registerScope('console.storefront', () => null);
            assert.strictEqual(this.service.crumbs.length, 1);
            remove();

            this.service.registerScope('console.storefront', () => {
                throw new Error('no store yet');
            });
            assert.deepEqual(this.service.crumbs, [{ label: 'Storefront', route: 'console.storefront' }]);
        });
    });
});
