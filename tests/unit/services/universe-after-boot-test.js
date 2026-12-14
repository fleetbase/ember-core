import { module, test } from 'qunit';
import { setupTest } from 'dummy/tests/helpers';
import Service from '@ember/service';

/**
 * `universe.afterBoot(fn)` against the real extension manager: it waits for
 * boot to finish, and when boot has already finished it still runs `fn`.
 *
 * Until #113 it forwarded to `extensionManager.afterBoot`, which does not
 * exist, so every call threw a TypeError.
 *
 * Boot state is an application-level singleton, so each test gives the
 * universe a stand-in application to keep it from leaking between tests.
 */
function fakeApplication() {
    const registrations = new Map();
    return {
        hasRegistration: (key) => registrations.has(key),
        register: (key, value) => registrations.set(key, value),
        resolveRegistration: (key) => registrations.get(key),
    };
}

module('Unit | Service | universe (afterBoot)', function (hooks) {
    setupTest(hooks);

    hooks.beforeEach(function () {
        for (const name of ['router', 'intl', 'url-search-params']) {
            this.owner.register(`service:${name}`, class extends Service {});
        }

        this.universe = this.owner.lookup('service:universe');
        this.universe.applicationInstance = fakeApplication();
        this.extensionManager = this.owner.lookup('service:universe/extension-manager');
    });

    test('it waits for boot to finish, then runs the callback with the universe', async function (assert) {
        const seen = [];

        const done = this.universe.afterBoot((universe) => seen.push(universe));
        await Promise.resolve();
        assert.deepEqual(seen, [], 'not yet: boot is still running');

        await this.universe.executeBootCallbacks();
        await done;

        assert.deepEqual(seen, [this.universe]);
    });

    test('it runs after the onBoot callbacks', async function (assert) {
        const order = [];

        const done = this.universe.afterBoot(() => order.push('afterBoot'));
        this.universe.onBoot(() => order.push('onBoot'));

        await this.universe.executeBootCallbacks();
        await done;

        assert.deepEqual(order, ['onBoot', 'afterBoot']);
    });

    test('called after boot has finished, it still runs the callback', async function (assert) {
        await this.universe.executeBootCallbacks();

        let ran = 0;
        await this.universe.afterBoot(() => ran++);

        assert.strictEqual(ran, 1);
    });

    test('it resolves with what the callback returns', async function (assert) {
        await this.universe.executeBootCallbacks();

        assert.strictEqual(await this.universe.afterBoot(async () => 'ready'), 'ready');
    });

    test('a throwing callback is logged and does not reject', async function (assert) {
        await this.universe.executeBootCallbacks();

        const originalError = console.error;
        const logged = [];
        console.error = (...args) => logged.push(args);

        try {
            const result = await this.universe.afterBoot(() => {
                throw new Error('boom');
            });

            assert.strictEqual(result, undefined);
            assert.strictEqual(logged.length, 1);
            assert.strictEqual(logged[0][1].message, 'boom');
        } finally {
            console.error = originalError;
        }
    });

    test('a non-function is ignored', async function (assert) {
        assert.strictEqual(await this.universe.afterBoot('not a function'), undefined);
        assert.strictEqual(await this.universe.afterBoot(null), undefined);
    });
});
