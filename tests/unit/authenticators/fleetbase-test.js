import { module, test } from 'qunit';
import { setupTest } from 'dummy/tests/helpers';
import Service from '@ember/service';
import FleetbaseAuthenticator, { AuthenticationError, RESTORE_RETRY_DELAYS } from '@fleetbase/ember-core/authenticators/fleetbase';

/**
 * The authenticator is delegation over the `fetch` service: it decides which
 * endpoint to call, what to send, and which responses count as failures.
 * A stubbed fetch records the calls and returns whatever a test needs.
 */
module('Unit | Authenticator | fleetbase', function (hooks) {
    setupTest(hooks);

    hooks.beforeEach(function () {
        this.gets = [];
        this.posts = [];
        this.getResponse = {};
        this.postResponse = {};
        // Errors the next gets reject with, in order; a get past them resolves with getResponse.
        this.getErrors = [];
        const testContext = this;

        this.owner.register(
            'service:fetch',
            class extends Service {
                get(path, query, options) {
                    testContext.gets.push({ path, query, options });
                    if (testContext.getErrors.length) {
                        return Promise.reject(testContext.getErrors.shift());
                    }
                    return Promise.resolve(testContext.getResponse);
                }
                post(path, body, options) {
                    testContext.posts.push({ path, body, options });
                    return Promise.resolve(testContext.postResponse);
                }
            }
        );

        this.owner.register('service:session', class extends Service {});
        this.owner.register('authenticator:fleetbase', FleetbaseAuthenticator);
        this.authenticator = this.owner.lookup('authenticator:fleetbase');
    });

    module('AuthenticationError', function () {
        test('it carries a message and a code', function (assert) {
            const error = new AuthenticationError('Nope', 'bad_credentials');

            assert.strictEqual(error.message, 'Nope');
            assert.strictEqual(error.code, 'bad_credentials');
            assert.strictEqual(error.getCode(), 'bad_credentials');
        });

        test('it is a real Error', function (assert) {
            assert.true(new AuthenticationError('Nope') instanceof Error);
        });

        test('the code is optional', function (assert) {
            assert.strictEqual(new AuthenticationError('Nope').getCode(), undefined);
        });
    });

    module('restore', function () {
        test('it asks the session endpoint with the stored token', async function (assert) {
            await this.authenticator.restore({ token: 'abc123' });

            assert.deepEqual(this.gets, [{ path: 'auth/session', query: {}, options: { headers: { Authorization: 'Bearer abc123' } } }]);
        });

        test('it resolves with the response', async function (assert) {
            this.getResponse = { token: 'renewed', restore: true };

            assert.deepEqual(await this.authenticator.restore({ token: 'abc123' }), { token: 'renewed', restore: true });
        });

        test('an explicit restore false is rejected', async function (assert) {
            this.getResponse = { restore: false, error: 'Session expired' };

            await assert.rejects(this.authenticator.restore({ token: 'abc123' }), (error) => error instanceof AuthenticationError && error.message === 'Session expired');
        });

        test('only an exact false rejects', async function (assert) {
            this.getResponse = { restore: null };

            assert.deepEqual(await this.authenticator.restore({ token: 'abc123' }), { restore: null }, 'a missing flag is not a failure');
        });

        module('when the server cannot answer', function (hooks) {
            // The real delays add up to ~13 s; the retry schedule is what is under test, not the clock.
            hooks.beforeEach(function () {
                this.delays = [...RESTORE_RETRY_DELAYS];
                RESTORE_RETRY_DELAYS.fill(0);
            });

            hooks.afterEach(function () {
                RESTORE_RETRY_DELAYS.splice(0, RESTORE_RETRY_DELAYS.length, ...this.delays);
            });

            function withStatus(status, message = `HTTP ${status}`) {
                const error = new Error(message);
                error.status = status;
                return error;
            }

            test('it waits about 13 seconds in all, backing off', function (assert) {
                assert.deepEqual(this.delays, [1000, 2000, 4000, 6000]);
            });

            test('a 401 signs out at once', async function (assert) {
                this.getErrors = [withStatus(401, 'Unauthenticated')];

                await assert.rejects(this.authenticator.restore({ token: 'abc123' }), /Unauthenticated/);
                assert.strictEqual(this.gets.length, 1, 'no retry');
            });

            test('a 403 signs out at once', async function (assert) {
                this.getErrors = [withStatus(403, 'Forbidden')];

                await assert.rejects(this.authenticator.restore({ token: 'abc123' }), /Forbidden/);
                assert.strictEqual(this.gets.length, 1);
            });

            test('a status given as a string still counts', async function (assert) {
                this.getErrors = [withStatus('401', 'Unauthenticated')];

                await assert.rejects(this.authenticator.restore({ token: 'abc123' }), /Unauthenticated/);
                assert.strictEqual(this.gets.length, 1);
            });

            test('a 5xx is retried and the answer that follows is used', async function (assert) {
                this.getErrors = [withStatus(503), withStatus(502)];
                this.getResponse = { token: 'renewed', restore: true };

                assert.deepEqual(await this.authenticator.restore({ token: 'abc123' }), { token: 'renewed', restore: true });
                assert.strictEqual(this.gets.length, 3);
            });

            test('a network failure is retried', async function (assert) {
                this.getErrors = [new TypeError('Failed to fetch')];
                this.getResponse = { restore: true };

                assert.deepEqual(await this.authenticator.restore({ token: 'abc123' }), { restore: true });
                assert.strictEqual(this.gets.length, 2);
            });

            test('restore false after a retry still signs out', async function (assert) {
                this.getErrors = [withStatus(500)];
                this.getResponse = { restore: false, error: 'Session expired' };

                await assert.rejects(this.authenticator.restore({ token: 'abc123' }), (error) => error instanceof AuthenticationError && error.message === 'Session expired');
                assert.strictEqual(this.gets.length, 2);
            });

            test('a 401 after retries signs out', async function (assert) {
                this.getErrors = [withStatus(500), withStatus(429), withStatus(401, 'Unauthenticated')];

                await assert.rejects(this.authenticator.restore({ token: 'abc123' }), /Unauthenticated/);
                assert.strictEqual(this.gets.length, 3);
            });

            test('a server still unreachable after every retry keeps the stored session', async function (assert) {
                const data = { token: 'abc123', user: 'user-1' };
                this.getErrors = [withStatus(500), withStatus(500), new TypeError('Failed to fetch'), withStatus(504), withStatus(503), withStatus(500)];

                assert.strictEqual(await this.authenticator.restore(data), data, 'resolves with the stored session data');
                assert.strictEqual(this.gets.length, RESTORE_RETRY_DELAYS.length + 1, 'the first try and one per delay');
            });

            test('an error with no message is still retried, then the session kept', async function (assert) {
                const data = { token: 'abc123' };
                this.getErrors = [undefined, null, {}, 'down', {}];

                assert.strictEqual(await this.authenticator.restore(data), data);
            });
        });
    });

    module('authenticate', function () {
        test('it posts the credentials to the login endpoint', async function (assert) {
            await this.authenticator.authenticate({ email: 'a@b.c', password: 'secret' });

            assert.deepEqual(this.posts, [{ path: 'auth/login', body: { email: 'a@b.c', password: 'secret', remember: false }, options: {} }]);
        });

        test('remember is passed through', async function (assert) {
            await this.authenticator.authenticate({ email: 'a@b.c' }, true);

            assert.true(this.posts[0].body.remember);
        });

        test('a custom path and options are honoured', async function (assert) {
            await this.authenticator.authenticate({}, false, 'auth/sso', { headers: { 'X-Tenant': 'acme' } });

            assert.strictEqual(this.posts[0].path, 'auth/sso');
            assert.deepEqual(this.posts[0].options, { headers: { 'X-Tenant': 'acme' } });
        });

        test('it defaults to empty credentials', async function (assert) {
            await this.authenticator.authenticate();

            assert.deepEqual(this.posts[0].body, { remember: false });
        });

        test('it resolves with the response', async function (assert) {
            this.postResponse = { token: 'abc123' };

            assert.deepEqual(await this.authenticator.authenticate({}), { token: 'abc123' });
        });

        test('an errors array is rejected with its first entry and the response code', async function (assert) {
            this.postResponse = { errors: ['Invalid password', 'ignored'], code: 'bad_credentials' };

            await assert.rejects(
                this.authenticator.authenticate({}),
                (error) => error instanceof AuthenticationError && error.message === 'Invalid password' && error.getCode() === 'bad_credentials'
            );
        });

        test('an empty errors array still rejects, with a fallback message', async function (assert) {
            this.postResponse = { errors: [] };

            await assert.rejects(this.authenticator.authenticate({}), (error) => error.message === 'Authentication failed!' && error.getCode() === undefined);
        });
    });

    module('invalidate', function () {
        test('it posts to the logout endpoint', async function (assert) {
            await this.authenticator.invalidate({ token: 'abc123' });

            assert.deepEqual(this.posts, [{ path: 'auth/logout', body: undefined, options: undefined }]);
        });

        test('it resolves with whatever logout returned', async function (assert) {
            this.postResponse = { ok: true };

            assert.deepEqual(await this.authenticator.invalidate({}), { ok: true });
        });
    });
});
