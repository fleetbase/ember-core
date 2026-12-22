import { module, test } from 'qunit';
import { setupTest } from 'dummy/tests/helpers';
import Service from '@ember/service';
import SessionService, { USER_RETRY_DELAYS, RECONNECTING_MESSAGE, isServerUnreachable } from '@fleetbase/ember-core/services/session';

/**
 * The session flows: post-authentication redirect, current-user loading, and
 * invalidation with its loading overlay.
 *
 * `handleInvalidation` is deliberately NOT exercised. It calls
 * `super.handleInvalidation`, and ember-simple-auth's implementation is
 * responsible for the post-logout redirect — which, if it navigates, would take
 * the whole test page with it and kill the run rather than fail one assertion.
 * The package is not resolvable in this checkout, so that could not be verified
 * either way, and an unverifiable suite-wide risk is not worth a few statements.
 * Its event-firing half is covered through _fireSessionEvent in the sibling
 * session-behaviour test.
 *
 * Loader nodes are left attached where the service schedules its own removal —
 * removing them here too would make that timer's removeChild throw
 * asynchronously and land on whichever test happened to be running.
 */
module('Unit | Service | session (flows)', function (hooks) {
    setupTest(hooks);

    hooks.beforeEach(function () {
        this.transitions = [];
        this.invalidations = 0;
        this.loadResult = { id: 'user-1' };
        this.loadRejects = false;
        const testContext = this;

        this.owner.register(
            'service:router',
            class extends Service {
                transitionTo(...args) {
                    testContext.transitions.push(args);
                    return testContext.transitionRejects ? Promise.reject(new Error('route not found')) : Promise.resolve('transitioned');
                }
            }
        );

        this.owner.register(
            'service:current-user',
            class extends Service {
                load() {
                    return testContext.loadRejects ? Promise.reject(new Error('load failed')) : Promise.resolve(testContext.loadResult);
                }
                promiseUser() {
                    return testContext.loadRejects ? Promise.reject(new Error('promise failed')) : Promise.resolve(testContext.loadResult);
                }
            }
        );

        for (const name of ['fetch', 'notifications', 'intl', 'events', 'universe']) {
            this.owner.register(`service:${name}`, class extends Service {});
        }

        this.owner.register('service:fleetbase-session', SessionService);
        this.service = this.owner.lookup('service:fleetbase-session');
        this.service._fireSessionEvent = () => {};

        // ember-simple-auth's internal session object owns invalidate().
        Object.defineProperty(this.service, 'session', {
            value: {
                invalidate: () => {
                    testContext.invalidations += 1;
                    return Promise.resolve();
                },
            },
            configurable: true,
            writable: true,
        });
    });

    module('showLoader', function () {
        test('it appends an overlay carrying the message', function (assert) {
            const loader = this.service.showLoader('Starting session...');

            try {
                assert.strictEqual(loader.parentNode, document.body);
                assert.true(loader.classList.contains('overloader'));
                assert.true(loader.innerHTML.includes('Starting session...'));
            } finally {
                // showLoader schedules no removal of its own, so this one is
                // safe to take away here.
                loader.remove();
            }
        });

        test('each call builds its own node', function (assert) {
            const first = this.service.showLoader('One');
            const second = this.service.showLoader('Two');

            try {
                assert.notStrictEqual(first, second);
            } finally {
                first.remove();
                second.remove();
            }
        });
    });

    module('handleAuthentication', function () {
        test('it records when the session started', async function (assert) {
            assert.strictEqual(this.service._sessionStartedAt, null);

            await this.service.handleAuthentication();

            assert.true(typeof this.service._sessionStartedAt === 'number');
        });

        test('it transitions to the redirect target', async function (assert) {
            this.service.setRedirect('console.settings');

            await this.service.handleAuthentication();

            assert.deepEqual(this.transitions, [['console.settings']]);
        });

        test('it defaults to the console', async function (assert) {
            await this.service.handleAuthentication();

            assert.deepEqual(this.transitions, [['console']]);
        });

        test('onboarding skips the redirect entirely', async function (assert) {
            this.service.isOnboarding();

            await this.service.handleAuthentication();

            assert.deepEqual(this.transitions, [], 'the onboarding flow routes itself');
            assert.true(typeof this.service._sessionStartedAt === 'number', 'but the session still starts');
        });

        test('a failed transition is swallowed rather than thrown', async function (assert) {
            this.transitionRejects = true;

            await this.service.handleAuthentication();

            assert.deepEqual(this.transitions.length, 1, 'it was attempted and the failure absorbed');
        });

        test('it fires the authenticated event', async function (assert) {
            const fired = [];
            this.service._fireSessionEvent = (name) => fired.push(name);

            await this.service.handleAuthentication();

            assert.deepEqual(fired, ['session.authenticated']);
        });
    });

    module('loadCurrentUser', function () {
        test('it returns the loaded user', async function (assert) {
            assert.strictEqual(await this.service.loadCurrentUser(), this.loadResult);
            assert.strictEqual(this.invalidations, 0);
        });

        test('no user invalidates the session', async function (assert) {
            this.loadResult = null;

            await this.service.loadCurrentUser();

            assert.strictEqual(this.invalidations, 1);
        });

        test('a failed load invalidates the session', async function (assert) {
            this.loadRejects = true;

            await this.service.loadCurrentUser();

            assert.strictEqual(this.invalidations, 1);
        });
    });

    module('promiseCurrentUser', function () {
        test('it returns the user', async function (assert) {
            assert.strictEqual(await this.service.promiseCurrentUser(), this.loadResult);
            assert.strictEqual(this.invalidations, 0);
        });

        test('no user aborts and invalidates once', async function (assert) {
            this.loadResult = null;
            let aborted = 0;
            const transition = { abort: () => (aborted += 1) };

            await assert.rejects(this.service.promiseCurrentUser(transition), /Session authentication failed/);

            assert.strictEqual(aborted, 1);
            assert.strictEqual(this.invalidations, 1);
        });

        test('a failed promise aborts and rethrows the original error', async function (assert) {
            this.loadRejects = true;
            let aborted = 0;

            await assert.rejects(this.service.promiseCurrentUser({ abort: () => (aborted += 1) }), /promise failed/);

            assert.strictEqual(aborted, 1);
            assert.strictEqual(this.invalidations, 1);
        });

        test('it copes with no transition to abort', async function (assert) {
            this.loadRejects = true;

            await assert.rejects(this.service.promiseCurrentUser(), /promise failed/);

            assert.strictEqual(this.invalidations, 1);
        });
    });

    module('invalidateWithLoader', function () {
        test('it shows an overlay and invalidates', async function (assert) {
            await this.service.invalidateWithLoader('Ending session...');

            assert.strictEqual(this.invalidations, 1);
            assert.true(this.service.isLoaderNodeOpen, 'the flag stays set until the scheduled removal runs');
        });

        test('an already-open loader is not stacked', async function (assert) {
            this.service.isLoaderNodeOpen = true;

            await this.service.invalidateWithLoader('Ending session...');

            assert.strictEqual(this.invalidations, 1, 'it still invalidates');
        });

        test('a failed sign out takes the overlay away and is reported to the caller', async function (assert) {
            const overlays = document.querySelectorAll('.overloader').length;
            this.service.session.invalidate = () => Promise.reject(new Error('offline'));

            await assert.rejects(this.service.invalidateWithLoader('Ending session...'), /offline/);

            assert.false(this.service.isLoaderNodeOpen);
            assert.strictEqual(document.querySelectorAll('.overloader').length, overlays);
        });

        test('the message is optional', async function (assert) {
            await this.service.invalidateWithLoader();

            assert.strictEqual(this.invalidations, 1);
        });
    });

    module('promiseCurrentUser without a transition to abort', function () {
        test('no user still invalidates once, with nothing to abort', async function (assert) {
            this.loadResult = null;

            await assert.rejects(this.service.promiseCurrentUser(), /Session authentication failed/);

            assert.strictEqual(this.invalidations, 1);
        });

        test('a rejection carrying no message falls back to the default text', async function (assert) {
            const messages = [];
            this.service.invalidateWithLoader = (message) => {
                messages.push(message);
                return Promise.resolve();
            };
            this.owner.lookup('service:current-user').promiseUser = () => Promise.reject({ code: 'no-message' });

            await assert.rejects(this.service.promiseCurrentUser());

            assert.deepEqual(messages, ['Session authentication failed...'], 'rather than showing "undefined" to the user');
        });
    });

    module('isServerUnreachable', function () {
        function withStatus(status) {
            const error = new Error(`HTTP ${status}`);
            error.status = status;
            return error;
        }

        test('5xx, 429 and 408 mean the server could not answer', function (assert) {
            for (const status of [500, 502, 503, 504, 429, 408, '503']) {
                assert.true(isServerUnreachable(withStatus(status)), String(status));
            }
        });

        test('a rejection is not unreachable', function (assert) {
            for (const status of [400, 401, 403, 404, 422]) {
                assert.false(isServerUnreachable(withStatus(status)), String(status));
            }
        });

        test('an adapter error carries the status in its errors', function (assert) {
            assert.true(isServerUnreachable({ errors: [{ status: '502' }] }));
            assert.false(isServerUnreachable({ errors: [{ status: '401' }] }));
        });

        test('aborts, timeouts and fetch network failures are unreachable', function (assert) {
            assert.true(isServerUnreachable({ code: 'AbortError' }));
            assert.true(isServerUnreachable({ code: 'TimeoutError' }));
            assert.true(isServerUnreachable(new TypeError('Failed to fetch')), 'Chrome');
            assert.true(isServerUnreachable(new TypeError('Load failed')), 'Safari');
            assert.true(isServerUnreachable(new TypeError('NetworkError when attempting to fetch resource.')), 'Firefox');
        });

        test('anything else is not', function (assert) {
            assert.false(isServerUnreachable(null));
            assert.false(isServerUnreachable(undefined));
            assert.false(isServerUnreachable(new TypeError('x is not a function')));
            assert.false(isServerUnreachable(new Error('Failed to fetch')), 'only a TypeError is fetch’s own');
            assert.false(isServerUnreachable(Object.assign(new TypeError(), { message: undefined })));
            assert.false(isServerUnreachable({}));
        });
    });

    module('promiseCurrentUser while the server cannot be reached', function (hooks) {
        hooks.beforeEach(function () {
            this.delays = [...USER_RETRY_DELAYS];
            USER_RETRY_DELAYS.fill(0);
            this.service.session.isAuthenticated = true;

            // Each call takes the next outcome: an Error rejects, anything else resolves.
            this.outcomes = [];
            this.attempts = 0;
            this.owner.lookup('service:current-user').promiseUser = () => {
                this.attempts += 1;
                const next = this.outcomes.shift();
                if (this.onAttempt) {
                    this.onAttempt(this.attempts);
                }
                return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
            };

            this.unreachable = (status = 503) => Object.assign(new Error(`HTTP ${status}`), { status });
        });

        hooks.afterEach(function () {
            USER_RETRY_DELAYS.splice(0, USER_RETRY_DELAYS.length, ...this.delays);
            document.querySelector('#boot-loader')?.remove();
        });

        test('it backs off up to 15 seconds between attempts', function (assert) {
            assert.deepEqual(this.delays, [1000, 2000, 4000, 8000, 15000]);
            assert.strictEqual(RECONNECTING_MESSAGE, 'Can’t reach the server · retrying…');
        });

        test('it retries until the server answers, then returns the user without signing out', async function (assert) {
            this.outcomes = [
                this.unreachable(503),
                new TypeError('Failed to fetch'),
                this.unreachable(429),
                this.unreachable(408),
                this.unreachable(500),
                this.unreachable(502),
                { id: 'user-1' },
            ];

            assert.deepEqual(await this.service.promiseCurrentUser(), { id: 'user-1' });
            assert.strictEqual(this.attempts, 7, 'past the last delay, which repeats');
            assert.strictEqual(this.invalidations, 0);
        });

        test('the startup loader says so meanwhile, and gets its text back', async function (assert) {
            const loader = document.createElement('div');
            loader.id = 'boot-loader';
            loader.innerHTML = '<span class="loading-message">Loading…</span>';
            document.body.appendChild(loader);
            const message = loader.querySelector('.loading-message');
            const seen = [];
            this.onAttempt = () => seen.push(message.textContent);
            this.outcomes = [this.unreachable(), this.unreachable(), { id: 'user-1' }];

            await this.service.promiseCurrentUser();

            assert.deepEqual(seen, ['Loading…', RECONNECTING_MESSAGE, RECONNECTING_MESSAGE]);
            assert.strictEqual(message.textContent, 'Loading…');
        });

        test('with no startup loader an overlay says so, and is removed', async function (assert) {
            const seen = [];
            this.onAttempt = () => seen.push(document.querySelectorAll('.overloader').length);
            const before = document.querySelectorAll('.overloader').length;
            this.outcomes = [this.unreachable(), this.unreachable(), { id: 'user-1' }];

            await this.service.promiseCurrentUser();

            assert.deepEqual(seen, [before, before + 1, before + 1], 'one overlay, not one per attempt');
            assert.strictEqual(document.querySelectorAll('.overloader').length, before);
        });

        test('a rejection after retries signs out', async function (assert) {
            const rejected = Object.assign(new Error('Unauthenticated'), { status: 401 });
            this.outcomes = [this.unreachable(), rejected];
            let aborted = 0;

            await assert.rejects(this.service.promiseCurrentUser({ abort: () => (aborted += 1) }), /Unauthenticated/);
            assert.strictEqual(this.attempts, 2);
            assert.strictEqual(aborted, 1);
            assert.strictEqual(this.invalidations, 1);
        });

        test('an aborted transition stops retrying', async function (assert) {
            this.outcomes = [this.unreachable()];

            await assert.rejects(this.service.promiseCurrentUser({ isAborted: true, abort() {} }), /HTTP 503/);
            assert.strictEqual(this.attempts, 1);
        });

        test('a session signed out meanwhile stops retrying', async function (assert) {
            this.service.session.isAuthenticated = false;
            this.outcomes = [this.unreachable()];

            await assert.rejects(this.service.promiseCurrentUser(), /HTTP 503/);
            assert.strictEqual(this.attempts, 1);
        });
    });
});
