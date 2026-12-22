import { module, test } from 'qunit';
import { setupTest } from 'dummy/tests/helpers';
import Service from '@ember/service';
import { firstApiCredential } from '@fleetbase/ember-core/services/sandbox';
import { services } from '@fleetbase/ember-core/exports/services';

/**
 * The sandbox service switches the console's test mode: the `sandbox` option,
 * the body class (through the theme service), the store, the test API key and
 * a route refresh. Every collaborator is stubbed and records what it was asked.
 */
module('Unit | Service | sandbox', function (hooks) {
    setupTest(hooks);

    hooks.beforeEach(function () {
        const testContext = this;
        this.options = {};
        this.calls = [];
        this.cannot = false;
        this.keysResponse = { api_credentials: [{ uuid: 'key-1' }] };
        this.keysError = null;
        this.refreshes = 0;

        this.owner.register(
            'service:current-user',
            class extends Service {
                getOption(key, fallback) {
                    return key in testContext.options ? testContext.options[key] : fallback;
                }
                setOption(key, value) {
                    testContext.options[key] = value;
                }
            }
        );
        this.owner.register(
            'service:theme',
            class extends Service {
                setEnvironment() {
                    testContext.calls.push(['theme.setEnvironment', testContext.options.sandbox]);
                }
            }
        );
        this.owner.register(
            'service:store',
            class extends Service {
                unloadAll() {
                    testContext.calls.push(['store.unloadAll']);
                }
            }
        );
        this.owner.register(
            'service:fetch',
            class extends Service {
                get(path, query) {
                    testContext.calls.push(['fetch.get', path, query]);
                    return testContext.keysError ? Promise.reject(testContext.keysError) : Promise.resolve(testContext.keysResponse);
                }
            }
        );
        this.owner.register(
            'service:abilities',
            class extends Service {
                cannot(ability) {
                    testContext.calls.push(['abilities.cannot', ability]);
                    return testContext.cannot;
                }
            }
        );
        this.owner.register(
            'service:notifications',
            class extends Service {
                messages = [];
                info(message) {
                    this.messages.push(message);
                }
            }
        );
        this.owner.register(
            'service:router',
            class extends Service {
                refresh() {
                    testContext.refreshes += 1;
                    return Promise.resolve();
                }
            }
        );

        this.service = this.owner.lookup('service:sandbox');
        this.notifications = this.owner.lookup('service:notifications');
    });

    module('firstApiCredential', function () {
        test('it reads the first record of each response shape', function (assert) {
            assert.deepEqual(firstApiCredential([{ uuid: 'a' }, { uuid: 'b' }]), { uuid: 'a' }, 'a bare array');
            assert.deepEqual(firstApiCredential({ api_credentials: [{ uuid: 'a' }] }), { uuid: 'a' });
            assert.deepEqual(firstApiCredential({ apiCredentials: [{ uuid: 'b' }] }), { uuid: 'b' });
            assert.deepEqual(firstApiCredential({ data: [{ uuid: 'c' }] }), { uuid: 'c' });
        });

        test('it is null when there is nothing to read', function (assert) {
            assert.strictEqual(firstApiCredential([]), null);
            assert.strictEqual(firstApiCredential({}), null);
            assert.strictEqual(firstApiCredential(null), null);
            assert.strictEqual(firstApiCredential(undefined), null);
            assert.strictEqual(firstApiCredential({ api_credentials: 'nope' }), null);
        });
    });

    test('engines share it', function (assert) {
        assert.true(services.includes('sandbox'));
    });

    module('state', function () {
        test('it is off unless the sandbox option is exactly true', function (assert) {
            assert.false(this.service.isEnabled);

            this.options.sandbox = 'yes';
            assert.false(this.service.isEnabled);

            this.options.sandbox = true;
            assert.true(this.service.isEnabled);
        });

        test('before any switch there is no missing-key notice', function (assert) {
            assert.false(this.service.hasNoTestKey);
        });

        test('testKey reads the option, null when unset', function (assert) {
            assert.strictEqual(this.service.testKey, null);

            this.options.testKey = 'key-9';
            assert.strictEqual(this.service.testKey, 'key-9');
        });

        test('setTestKey names the key, and a blank one clears it', function (assert) {
            const revision = this.service.revision;

            this.service.setTestKey('key-2');
            assert.strictEqual(this.options.testKey, 'key-2');
            assert.strictEqual(this.service.revision, revision + 1, 'getters recompute');

            this.service.setTestKey('');
            assert.strictEqual(this.options.testKey, null);

            this.service.setTestKey();
            assert.strictEqual(this.options.testKey, null);
        });

        test('the router prefers host-router', function (assert) {
            const hostRouter = { refresh() {} };
            this.owner.register('service:host-router', hostRouter, { instantiate: false });

            assert.strictEqual(this.service.router, hostRouter);
        });
    });

    module('toggle', function () {
        test('switching on sets the option, the body class, empties the store, picks the first test key and refreshes', async function (assert) {
            const result = await this.service.toggle.perform(true);

            assert.true(result);
            assert.true(this.options.sandbox);
            assert.strictEqual(this.options.testKey, 'key-1');
            assert.true(this.service.isEnabled);
            assert.strictEqual(this.service.testKey, 'key-1');
            assert.false(this.service.hasNoTestKey);
            assert.deepEqual(this.calls, [
                ['theme.setEnvironment', true],
                ['store.unloadAll'],
                ['abilities.cannot', 'developers list api-key'],
                ['fetch.get', 'api-credentials', { limit: 1, sort: '-created_at' }],
            ]);
            assert.strictEqual(this.refreshes, 1);
            assert.deepEqual(this.notifications.messages, [], 'nothing to say when a key was found');
        });

        test('a key with only an id is used', async function (assert) {
            this.keysResponse = [{ id: 'key-id' }];

            await this.service.toggle.perform(true);

            assert.strictEqual(this.options.testKey, 'key-id');
        });

        test('with no argument it flips', async function (assert) {
            assert.true(await this.service.toggle.perform());
            assert.false(await this.service.toggle.perform());
            assert.false(this.options.sandbox);
        });

        test('switching off clears the key and asks for none', async function (assert) {
            this.options.sandbox = true;
            this.options.testKey = 'key-1';

            const result = await this.service.toggle.perform(false);

            assert.false(result);
            assert.false(this.options.sandbox);
            assert.strictEqual(this.options.testKey, null, 'a key from the other environment means nothing');
            assert.false(this.calls.some(([name]) => name === 'fetch.get'));
            assert.strictEqual(this.refreshes, 1);
            assert.deepEqual(this.notifications.messages, []);
        });

        test('an organization with no test key says so', async function (assert) {
            this.keysResponse = { api_credentials: [] };

            await this.service.toggle.perform(true);

            assert.true(this.options.sandbox, 'test mode is on without one');
            assert.strictEqual(this.options.testKey, null);
            assert.true(this.service.hasNoTestKey);
            assert.strictEqual(this.notifications.messages.length, 1);
            assert.true(this.notifications.messages[0].includes('no test API key'));
        });

        test('someone who may not list keys gets no key and no request', async function (assert) {
            this.cannot = true;

            await this.service.toggle.perform(true);

            assert.false(this.calls.some(([name]) => name === 'fetch.get'));
            assert.true(this.service.hasNoTestKey);
        });

        test('a failed key lookup is treated as no key', async function (assert) {
            this.keysError = new Error('boom');

            await this.service.toggle.perform(true);

            assert.true(this.options.sandbox);
            assert.strictEqual(this.options.testKey, null);
            assert.true(this.service.hasNoTestKey);
        });

        test('switching off after a keyless switch on clears the notice flag', async function (assert) {
            this.keysResponse = [];
            await this.service.toggle.perform(true);
            assert.true(this.service.hasNoTestKey);

            await this.service.toggle.perform(false);
            assert.false(this.service.hasNoTestKey);
        });

        test('with no router it still switches', async function (assert) {
            Object.defineProperty(this.service, 'router', { value: undefined });

            assert.true(await this.service.toggle.perform(true));
            assert.true(this.options.sandbox);
            assert.strictEqual(this.refreshes, 0);
        });
    });
});
