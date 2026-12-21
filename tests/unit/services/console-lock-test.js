import { module, test } from 'qunit';
import { setupTest } from 'dummy/tests/helpers';
import Service from '@ember/service';
import Evented from '@ember/object/evented';
import { run } from '@ember/runloop';
import { consoleLockState } from '@fleetbase/ember-core/services/console-lock';

/**
 * The console lock keeps an organization out of every page but a few. The stub
 * router reports transitions the way Ember's does: `routeWillChange` with a
 * transition that can be aborted, then `routeDidChange` once the page is there.
 */
function routeInfo(name, params = {}) {
    return { name, params, parent: { name: 'console', params: {}, parent: null } };
}

class RouterStub extends Service.extend(Evented) {
    currentRoute = null;
    visits = [];

    begin(name, params = {}) {
        const transition = {
            to: routeInfo(name, params),
            isAborted: false,
            isActive: true,
            abort() {
                this.isAborted = true;
            },
        };
        this.trigger('routeWillChange', transition);
        return transition;
    }

    arrive(transition) {
        transition.isActive = false;
        this.currentRoute = transition.to;
        this.trigger('routeDidChange', transition);
    }

    transitionTo(name, ...models) {
        this.visits.push([name, ...models]);
        this.go(name, models.length ? { slug: models[0] } : {});
    }

    go(name, params) {
        const transition = this.begin(name, params);
        if (!transition.isAborted) {
            this.arrive(transition);
        }
    }
}

const SUSPENDED = { route: 'console.virtual', models: ['org-suspended'] };
const LOCK = { routes: ['console.settings', 'console.account'], landing: SUSPENDED, reason: 'Subscription ended' };

module('Unit | Service | console-lock', function (hooks) {
    setupTest(hooks);

    hooks.beforeEach(function () {
        consoleLockState.locks = [];
        this.owner.register('service:router', RouterStub);
        this.router = this.owner.lookup('service:router');
        this.service = this.owner.lookup('service:console-lock');
    });

    hooks.afterEach(function () {
        consoleLockState.locks = [];
    });

    test('unlocked, every page is open and nothing is refused', function (assert) {
        assert.false(this.service.isLocked);
        assert.strictEqual(this.service.reason, null);
        assert.true(this.service.allows('console.fleet-ops'));
        this.router.go('console.fleet-ops');
        assert.deepEqual(this.router.visits, []);
        assert.strictEqual(this.router.currentRoute.name, 'console.fleet-ops');
    });

    test('lock needs an id and a landing route', function (assert) {
        assert.throws(() => this.service.lock('', LOCK), /requires an id/);
        assert.throws(() => this.service.lock('a'), /landing route/);
        assert.throws(() => this.service.lock('a', { landing: {} }), /landing route/);
    });

    test('allows the open routes and what is beneath them, the landing page and pages outside the console', function (assert) {
        this.service.lock('a', LOCK);
        assert.true(this.service.isLocked);
        assert.strictEqual(this.service.reason, 'Subscription ended');

        for (const [route, models] of [
            ['console.settings'],
            ['console.settings.virtual', ['billing']],
            ['console.settings_loading'],
            ['console.settings_error'],
            ['console.account.index'],
            ['console.virtual', ['org-suspended']],
            ['console.virtual', [{ id: 'org-suspended' }]],
            ['auth.login'],
            ['onboard.index'],
            ['virtual', ['routing']],
            ['loading'],
            ['error'],
            [undefined],
        ]) {
            assert.true(this.service.allows(route, models), `${route} is open`);
        }

        for (const [route, models] of [['console.home'], ['console.fleet-ops.operations'], ['console.settings-import'], ['console.virtual', ['other']], ['customer-portal']]) {
            assert.false(this.service.allows(route, models), `${route} is shut`);
        }
    });

    test('locking leaves a shut page at once and refuses the next ones', function (assert) {
        this.router.go('console.fleet-ops');
        this.service.lock('a', LOCK);
        assert.deepEqual(this.router.visits, [['console.virtual', 'org-suspended']]);

        const transition = this.router.begin('console.ledger');
        assert.true(transition.isAborted);
        assert.strictEqual(this.router.visits.length, 1, 'already on the landing page: it stays');

        this.router.go('console.settings.virtual', { slug: 'billing' });
        assert.strictEqual(this.router.currentRoute.name, 'console.settings.virtual');
        this.router.go('console.ledger');
        assert.strictEqual(this.router.currentRoute.name, 'console.virtual');
        assert.strictEqual(this.router.visits.length, 2);
    });

    test('an open page stays when the lock comes', function (assert) {
        this.router.go('console.account.index');
        this.service.lock('a', LOCK);
        assert.deepEqual(this.router.visits, []);
    });

    test('a page on its way when the lock comes is not kept', function (assert) {
        const shut = this.router.begin('console.fleet-ops');
        this.service.lock('a', LOCK);
        assert.true(shut.isAborted);
        assert.strictEqual(this.router.currentRoute.name, 'console.virtual');

        const open = this.router.begin('console.settings');
        this.service.lock('a', LOCK);
        assert.false(open.isAborted, 'an open one arrives');
    });

    test('a transition that began before the service did is caught when it arrives', function (assert) {
        this.service.lock('a', LOCK);
        this.router.arrive({ to: routeInfo('console.fleet-ops') });
        assert.strictEqual(this.router.currentRoute.name, 'console.virtual');
    });

    test('transitions already aborted, or to nowhere, are left alone', function (assert) {
        this.service.lock('a', LOCK);
        this.router.trigger('routeWillChange', { to: null });
        this.router.trigger('routeWillChange', { to: routeInfo('console.home'), isAborted: true });
        assert.deepEqual(this.router.visits, []);
    });

    test('with two locks a page is open only to both, and each gives its own landing', function (assert) {
        this.service.lock('a', LOCK);
        this.service.lock('b', { routes: ['console.settings', 'console.virtual'], landing: { route: 'console.settings.virtual', models: ['billing'] } });
        assert.false(this.service.allows('console.account'));
        assert.true(this.service.allows('console.settings'));
        this.router.go('console.account');
        assert.deepEqual(this.router.visits.at(-1), ['console.settings.virtual', 'billing']);
    });

    test('locking again with the same id replaces the lock, and unlock opens the console', function (assert) {
        this.service.lock('a', LOCK);
        this.service.lock('a', { ...LOCK, routes: ['console.admin'], reason: undefined });
        assert.strictEqual(consoleLockState.locks.length, 1);
        assert.false(this.service.allows('console.settings'));
        assert.strictEqual(this.service.reason, null);
        this.service.unlock('other');
        assert.true(this.service.isLocked);
        this.service.unlock('a');
        assert.false(this.service.isLocked);
    });

    test('an instance gives its own locks back when it goes, not another one’s', function (assert) {
        consoleLockState.locks = [{ id: 'main', routes: [], landing: SUSPENDED, reason: null }];
        this.service.lock('a', LOCK);
        this.service.lock('main', LOCK);
        run(this.service, 'destroy');
        assert.deepEqual(
            consoleLockState.locks.map(({ id }) => id),
            ['main']
        );
    });

    test('it works without a router that reports transitions', function (assert) {
        this.router.on = undefined;
        const service = this.owner.factoryFor('service:console-lock').create();
        service.lock('a', LOCK);
        assert.true(service.isLocked);
        run(service, 'destroy');
        assert.false(this.service.isLocked);
    });
});
