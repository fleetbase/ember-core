import { module, test } from 'qunit';
import { setupTest } from 'dummy/tests/helpers';
import Service from '@ember/service';
import Model, { attr } from '@ember-data/model';
import { compress } from 'compress-json';
import { REQUEST_CACHE_PREFIX, MAX_PERSISTED_RESPONSE_LENGTH } from '@fleetbase/ember-core/services/fetch';

/**
 * The verb helpers all funnel into `request`, so their contract is the
 * arguments they hand it — path, method, fetch options — which a stubbed
 * `request` captures without any network involvement.
 *
 * `parseJSON` and the two response helpers take a Response directly, so they
 * are driven with fixtures rather than stubs.
 */
class OrderConfigModel extends Model {
    @attr('string') name;
}

function response({ headers = {}, json = {}, text, status = 200, statusText = 'OK', ok = true } = {}) {
    return {
        status,
        statusText,
        ok,
        headers: { get: (key) => headers[key] ?? null },
        json: () => Promise.resolve(json),
        text: () => Promise.resolve(text),
    };
}

module('Unit | Service | fetch (request shaping)', function (hooks) {
    setupTest(hooks);

    hooks.beforeEach(function () {
        const testContext = this;

        this.owner.register(
            'service:session',
            class extends Service {
                data = { authenticated: {} };
                isAuthenticated = false;
            }
        );

        this.owner.register('model:order-config', OrderConfigModel);

        this.service = this.owner.lookup('service:fetch');
        this.store = this.owner.lookup('service:store');

        this.requests = [];
        this.requestResponse = undefined;
        this.service.request = (...args) => {
            testContext.requests.push(args);
            return Promise.resolve(testContext.requestResponse);
        };
        this.lastRequest = () => this.requests.at(-1);
    });

    hooks.afterEach(function () {
        this.service.localCache.clear();
    });

    module('verb helpers', function () {
        test('get builds a query string onto the path', async function (assert) {
            await this.service.get('orders', { status: 'active', limit: 5 });

            const [path, method] = this.lastRequest();
            assert.strictEqual(path, 'orders?status=active&limit=5');
            assert.strictEqual(method, 'GET');
        });

        test('get with no query leaves the path alone', async function (assert) {
            await this.service.get('orders');

            assert.strictEqual(this.lastRequest()[0], 'orders');
        });

        test('get passes no body', async function (assert) {
            await this.service.get('orders');

            assert.deepEqual(this.lastRequest()[2], {});
        });

        test('post sends a JSON body', async function (assert) {
            await this.service.post('orders', { name: 'Order A' });

            const [path, method, data] = this.lastRequest();
            assert.strictEqual(path, 'orders');
            assert.strictEqual(method, 'POST');
            assert.deepEqual(JSON.parse(data.body), { name: 'Order A' });
        });

        test('put, patch and delete each send their own method with a JSON body', async function (assert) {
            await this.service.put('orders/1', { name: 'Renamed' });
            assert.strictEqual(this.lastRequest()[1], 'PUT');
            assert.deepEqual(JSON.parse(this.lastRequest()[2].body), { name: 'Renamed' });

            await this.service.patch('orders/1', { name: 'Patched' });
            assert.strictEqual(this.lastRequest()[1], 'PATCH');

            await this.service.delete('orders/1', { force: true });
            assert.strictEqual(this.lastRequest()[1], 'DELETE');
            assert.deepEqual(JSON.parse(this.lastRequest()[2].body), { force: true });
        });

        test('the verbs default to an empty body', async function (assert) {
            await this.service.post('orders');

            assert.deepEqual(JSON.parse(this.lastRequest()[2].body), {});
        });

        test('options are passed through untouched', async function (assert) {
            const options = { normalizeToEmberData: true, headers: { 'X-A': '1' } };

            await this.service.post('orders', {}, options);

            assert.strictEqual(this.lastRequest()[3], options);
        });

        test('upload posts each file under the same form field', async function (assert) {
            const first = new Blob(['a'], { type: 'text/plain' });
            const second = new Blob(['b'], { type: 'text/plain' });

            await this.service.upload('files', [first, second]);

            const [path, method, data] = this.lastRequest();
            assert.strictEqual(path, 'files');
            assert.strictEqual(method, 'POST');
            assert.true(data.body instanceof FormData);
            assert.strictEqual(data.body.getAll('file').length, 2);
        });

        test('upload with no files still sends a form body', async function (assert) {
            await this.service.upload('files');

            assert.strictEqual(this.lastRequest()[2].body.getAll('file').length, 0);
        });
    });

    module('cachedGet', function () {
        test('get delegates when fromCache is set', async function (assert) {
            const calls = [];
            this.service.cachedGet = (...args) => {
                calls.push(args);
                return Promise.resolve('cached');
            };

            const result = await this.service.get('orders', { a: 1 }, { fromCache: true });

            assert.strictEqual(result, 'cached');
            assert.deepEqual(calls[0][0], 'orders');
            assert.deepEqual(calls[0][1], { a: 1 });
        });

        test('a cache miss requests and stores the response', async function (assert) {
            this.requestResponse = { orders: [1, 2] };

            const result = await this.service.cachedGet('orders');
            const key = this.service.requestCacheKey('orders');

            assert.deepEqual(result, { orders: [1, 2] });
            assert.deepEqual(this.service.localCache.get(key), { orders: [1, 2] }, 'the response is cached under its request key');
            assert.ok(this.service.localCache.get(`${key}-version`), 'with a version stamp');
            assert.strictEqual(this.service.localCache.get('orders'), undefined, 'not under the bare path');
        });

        test('the path in the cache key is dasherized', async function (assert) {
            this.requestResponse = { ok: true };

            await this.service.cachedGet('fleet-ops/orderConfigs');

            assert.true(this.service.requestCacheKey('fleet-ops/orderConfigs').endsWith(':fleet-ops/order-configs'));
            assert.ok(this.service.localCache.get(this.service.requestCacheKey('fleet-ops/orderConfigs')));
        });

        test('a cache hit is served without requesting', async function (assert) {
            const key = this.service.requestCacheKey('orders');
            this.service.localCache.set(key, { fromCache: true });
            this.service.localCache.set(`${key}-version`, new Date().toISOString());

            const result = await this.service.cachedGet('orders');

            assert.deepEqual(result, { fromCache: true });
            assert.deepEqual(this.requests, [], 'no request was made');
        });

        test('a second call is served from memory', async function (assert) {
            this.requestResponse = { orders: [1] };

            await this.service.cachedGet('orders');
            this.service.localCache.clear();
            const again = await this.service.cachedGet('orders');

            assert.deepEqual(again, { orders: [1] });
            assert.strictEqual(this.requests.length, 1, 'one request for both');
        });

        test('the same path with a different query is a different response', async function (assert) {
            this.requestResponse = { columns: 'a' };
            await this.service.cachedGet('lookup/countries', { columns: ['name'] });

            this.requestResponse = { columns: 'b' };
            const other = await this.service.cachedGet('lookup/countries', { columns: ['name', 'flag'] });

            assert.deepEqual(other, { columns: 'b' });
            assert.strictEqual(this.requests.length, 2);
        });

        test('an old path-only entry is not read', async function (assert) {
            this.service.localCache.set('orders', { legacy: true });
            this.service.localCache.set('orders-version', new Date().toISOString());
            this.requestResponse = { fresh: true };

            assert.deepEqual(await this.service.cachedGet('orders'), { fresh: true });
        });

        test('an expired entry is flushed and refetched', async function (assert) {
            const key = this.service.requestCacheKey('orders');
            const old = new Date();
            old.setDate(old.getDate() - 30);
            this.service.localCache.set(key, { stale: true });
            this.service.localCache.set(`${key}-version`, old.toISOString());
            this.requestResponse = { fresh: true };

            const result = await this.service.cachedGet('orders');

            assert.deepEqual(result, { fresh: true });
            assert.strictEqual(this.requests.length, 1);
            assert.deepEqual(this.service.localCache.get(key), { fresh: true }, 'the fresh response replaces it');
        });

        test('an entry with no version has expired', async function (assert) {
            const key = this.service.requestCacheKey('orders');
            this.service.localCache.set(key, { stale: true });
            this.requestResponse = { fresh: true };

            assert.deepEqual(await this.service.cachedGet('orders'), { fresh: true });
        });

        test('a cache exactly a month old has expired', async function (assert) {
            // Measured as elapsed time: a month is not "0 days" just because its day component is 0.
            const key = this.service.requestCacheKey('orders');
            const old = new Date();
            old.setMonth(old.getMonth() - 1);
            this.service.localCache.set(key, { stale: true });
            this.service.localCache.set(`${key}-version`, old.toISOString());
            this.requestResponse = { fresh: true };

            assert.deepEqual(await this.service.cachedGet('orders'), { fresh: true });
        });

        test('the expiry unit is configurable', async function (assert) {
            const key = this.service.requestCacheKey('orders');
            const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
            this.service.localCache.set(key, { stale: true });
            this.service.localCache.set(`${key}-version`, old.toISOString());
            this.requestResponse = { fresh: true };

            const result = await this.service.cachedGet('orders', {}, { expirationInterval: 1, expirationIntervalUnit: 'hour' });

            assert.deepEqual(result, { fresh: true }, 'two hours is past a one-hour window');
        });

        test('the expiry window is configurable', async function (assert) {
            const key = this.service.requestCacheKey('orders');
            const old = new Date();
            old.setDate(old.getDate() - 5);
            this.service.localCache.set(key, { stale: true });
            this.service.localCache.set(`${key}-version`, old.toISOString());

            const kept = await this.service.cachedGet('orders', {}, { expirationInterval: 30 });

            assert.deepEqual(kept, { stale: true }, 'five days is inside a thirty-day window');
            assert.deepEqual(this.requests, []);
        });

        test('clearData forces a refetch', async function (assert) {
            const key = this.service.requestCacheKey('orders');
            this.service.localCache.set(key, { stale: true });
            this.service.localCache.set(`${key}-version`, new Date().toISOString());
            this.requestResponse = { fresh: true };

            const result = await this.service.cachedGet('orders', {}, { clearData: true });

            assert.deepEqual(result, { fresh: true });
        });

        test('a cached payload can be normalized on the way out', async function (assert) {
            const key = this.service.requestCacheKey('orders');
            this.service.localCache.set(key, { 'order-config': [{ uuid: '1', name: 'A' }] });
            this.service.localCache.set(`${key}-version`, new Date().toISOString());

            const records = await this.service.cachedGet('orders', {}, { normalizeToEmberData: true, normalizeModelType: 'order-config' });

            assert.deepEqual(
                records.map((r) => r.name),
                ['A']
            );
        });

        test('a response over the size limit is kept in memory only', async function (assert) {
            assert.strictEqual(MAX_PERSISTED_RESPONSE_LENGTH, 256 * 1024);
            this.requestResponse = { blob: 'x'.repeat(MAX_PERSISTED_RESPONSE_LENGTH) };

            await this.service.cachedGet('lookup/countries');
            const key = this.service.requestCacheKey('lookup/countries');

            assert.strictEqual(this.service.localCache.get(key), undefined, 'not written to localStorage');
            assert.strictEqual(this.service.localCache.get(`${key}-version`), undefined);

            const again = await this.service.cachedGet('lookup/countries');
            assert.strictEqual(again, this.requestResponse, 'served from memory');
            assert.strictEqual(this.requests.length, 1);
        });

        test('a response that cannot be serialized is kept in memory only', async function (assert) {
            const circular = { a: 1 };
            circular.self = circular;
            this.requestResponse = circular;

            await this.service.cachedGet('orders');

            assert.strictEqual(this.service.localCache.get(this.service.requestCacheKey('orders')), undefined);
            assert.strictEqual(await this.service.cachedGet('orders'), circular);
            assert.strictEqual(this.requests.length, 1);
        });

        test('a storage quota error rolls the write back', async function (assert) {
            this.requestResponse = { orders: [1] };
            const key = this.service.requestCacheKey('orders');
            const localCache = this.service.localCache;
            const original = localCache.setProperties;
            const writes = [];
            localCache.setProperties = function (props) {
                writes.push(props);
                if (writes.length === 1) {
                    throw new Error('QuotaExceededError');
                }
                return original.call(this, props);
            };

            try {
                const result = await this.service.cachedGet('orders');

                assert.deepEqual(result, { orders: [1] }, 'the request still answers');
                assert.strictEqual(writes.length, 2, 'the failed write is followed by its removal');
                assert.deepEqual(Object.keys(writes[1]).sort(), [key, `${key}-version`].sort());
                assert.strictEqual(writes[1][key], undefined);
            } finally {
                localCache.setProperties = original;
            }

            assert.strictEqual(this.service.localCache.get(key), undefined, 'nothing left in storage');
            assert.strictEqual(await this.service.cachedGet('orders'), this.requestResponse, 'the in-memory copy still answers');
            assert.strictEqual(this.requests.length, 1);
        });

        test('a failure to remove an entry is not thrown', async function (assert) {
            const key = this.service.requestCacheKey('orders');
            this.service.localCache.set(key, { stale: true });
            this.requestResponse = { fresh: true };
            const localCache = this.service.localCache;
            const original = localCache.setProperties;
            localCache.setProperties = () => {
                throw new Error('storage');
            };

            try {
                assert.deepEqual(await this.service.cachedGet('orders'), { fresh: true });
            } finally {
                localCache.setProperties = original;
            }
        });
    });

    module('responses with nothing to store', function () {
        test('an empty response is cached as nothing', async function (assert) {
            this.requestResponse = undefined;

            assert.strictEqual(await this.service.cachedGet('orders'), undefined);
            assert.strictEqual(this.requests.length, 1);
        });
    });

    module('cache keys', function () {
        test('a key names the user, organization, path and sorted query', function (assert) {
            this.owner.lookup('service:session').data = { authenticated: { user: 'user-1' } };
            Object.defineProperty(this.service, 'currentUser', { value: { companyId: 'company-1' }, configurable: true });

            assert.strictEqual(REQUEST_CACHE_PREFIX, 'request:');
            assert.strictEqual(this.service.requestCacheKey('lookup/countries'), 'request:user-1:company-1:lookup/countries');
            assert.strictEqual(
                this.service.requestCacheKey('fleetOps/orders', { status: 'active', limit: 5 }),
                'request:user-1:company-1:fleet-ops/orders?limit=5&status=active',
                'query keys sorted, so the order they were written in does not matter'
            );
            assert.strictEqual(this.service.requestCacheKey('orders', { limit: 5, status: 'active' }), this.service.requestCacheKey('orders', { status: 'active', limit: 5 }));
        });

        test('with nobody signed in the key says so', function (assert) {
            Object.defineProperty(this.service, 'currentUser', { value: undefined, configurable: true });

            assert.strictEqual(this.service.requestCacheKey('orders'), 'request:anon:no-org:orders');
        });

        test('a shared key is the same for everyone', function (assert) {
            this.owner.lookup('service:session').data = { authenticated: { user: 'user-1' } };
            Object.defineProperty(this.service, 'currentUser', { value: { companyId: 'company-1' }, configurable: true });

            assert.strictEqual(this.service.requestCacheKey('lookup/countries', { columns: ['name'] }, { shared: true }), 'request:shared:all:lookup/countries?columns=name');
        });

        test('sharedCache stores the response under the shared key', async function (assert) {
            this.requestResponse = { countries: [] };

            await this.service.cachedGet('lookup/countries', {}, { sharedCache: true });

            assert.deepEqual(this.service.localCache.get('request:shared:all:lookup/countries'), { countries: [] });
        });

        test('different users do not share a response', async function (assert) {
            const session = this.owner.lookup('service:session');
            session.data = { authenticated: { user: 'user-1' } };
            this.requestResponse = { mine: 1 };
            await this.service.cachedGet('orders');

            session.data = { authenticated: { user: 'user-2' } };
            this.requestResponse = { mine: 2 };

            assert.deepEqual(await this.service.cachedGet('orders'), { mine: 2 });
            assert.strictEqual(this.requests.length, 2);
        });
    });

    module('cache maintenance', function () {
        test('flushing clears every cached response for the path, in memory and stored', async function (assert) {
            this.requestResponse = { a: 1 };
            await this.service.cachedGet('orders');
            await this.service.cachedGet('orders', { limit: 5 });
            await this.service.cachedGet('orders-archive');
            const plain = this.service.requestCacheKey('orders');
            const queried = this.service.requestCacheKey('orders', { limit: 5 });
            const other = this.service.requestCacheKey('orders-archive');

            this.service.flushRequestCache('orders');

            assert.strictEqual(this.service.localCache.get(plain), undefined);
            assert.strictEqual(this.service.localCache.get(`${plain}-version`), undefined);
            assert.strictEqual(this.service.localCache.get(queried), undefined, 'with any query');
            assert.deepEqual(this.service.localCache.get(other), { a: 1 }, 'a path that only starts the same is kept');

            await this.service.cachedGet('orders');
            assert.strictEqual(this.requests.length, 4, 'the memory copy went too');
        });

        test('flushing clears other users’ responses for the path too', function (assert) {
            this.service.localCache.set('request:user-9:company-9:orders', { a: 1 });

            this.service.flushRequestCache('orders');

            assert.strictEqual(this.service.localCache.get('request:user-9:company-9:orders'), undefined);
        });

        test('a cache another tab emptied holds nothing to prune or flush', function (assert) {
            const localCache = this.service.localCache;
            localCache.set('content', null);

            try {
                this.owner.register('service:another-fetch', this.owner.factoryFor('service:fetch').class);
                const another = this.owner.lookup('service:another-fetch');
                another.flushRequestCache('orders');
                assert.strictEqual(localCache.get('content'), null, 'nothing was written');
            } finally {
                localCache.reset();
            }
        });

        test('flushing also clears an old path-only entry', function (assert) {
            this.service.localCache.set('order-configs', { a: 1 });
            this.service.localCache.set('unrelated', { b: 1 });

            this.service.flushRequestCache('orderConfigs');

            assert.strictEqual(this.service.localCache.get('order-configs'), undefined, 'the path is dasherized');
            assert.deepEqual(this.service.localCache.get('unrelated'), { b: 1 });
        });

        test('old path-only entries are pruned when the service starts', function (assert) {
            const localCache = this.service.localCache;
            localCache.set('lookup/countries', { huge: true });
            localCache.set('lookup/countries-version', new Date().toISOString());
            localCache.set('console-version', 'v1');
            localCache.set('user-1:company-1:workspaces', { kept: true });
            localCache.set('user-1:company-1:workspaces-version', 'v');
            localCache.set('request:anon:no-org:orders', { kept: true });
            localCache.set('request:anon:no-org:orders-version', new Date().toISOString());

            const fresh = this.owner.factoryFor('service:fetch').create();

            assert.strictEqual(fresh.localCache.get('lookup/countries'), undefined);
            assert.strictEqual(fresh.localCache.get('lookup/countries-version'), undefined);
            assert.strictEqual(fresh.localCache.get('console-version'), 'v1', 'a key with no entry of its own is not a cached response');
            assert.deepEqual(fresh.localCache.get('user-1:company-1:workspaces'), { kept: true }, 'app-cache keys are left alone');
            assert.deepEqual(fresh.localCache.get('request:anon:no-org:orders'), { kept: true });
        });

        test('a failed prune is not thrown', function (assert) {
            const localCache = this.service.localCache;
            localCache.set('orders', { a: 1 });
            localCache.set('orders-version', 'v');
            const original = localCache.setProperties;
            localCache.setProperties = () => {
                throw new Error('storage');
            };

            try {
                this.owner.factoryFor('service:fetch').create();
                assert.deepEqual(localCache.get('orders'), { a: 1 }, 'left as it was');
            } finally {
                localCache.setProperties = original;
            }
        });

        test('a version mismatch clears the whole cache', function (assert) {
            this.service.localCache.set('orders', { a: 1 });
            this.service.localCache.set('console-version', 'ancient');

            this.service.shouldResetCache();

            assert.strictEqual(this.service.localCache.get('orders'), undefined);
            assert.notStrictEqual(this.service.localCache.get('console-version'), 'ancient', 'and records the current version');
        });

        test('a matching version leaves the cache alone', function (assert) {
            this.service.localCache.set('console-version', 'v1.2.3');
            this.service.localCache.set('orders', { a: 1 });
            const config = this.owner.resolveRegistration('config:environment');
            const original = config.APP.version;
            config.APP.version = 'v1.2.3';

            try {
                this.service.shouldResetCache();
            } finally {
                config.APP.version = original;
            }

            assert.deepEqual(this.service.localCache.get('orders'), { a: 1 });
            assert.strictEqual(this.service.localCache.get('console-version'), 'v1.2.3');
        });

        test('with no APP.version configured the cache is cleared on every call', function (assert) {
            // Pinned, not fixed. `shouldResetCache` clears whenever the stored
            // version is falsy OR differs from config.APP.version. When an app
            // does not set APP.version — as the dummy app does not — the stored
            // value is written as undefined, so the falsy branch trips again on
            // the very next call and the request cache can never survive.
            const config = this.owner.resolveRegistration('config:environment');
            assert.strictEqual(config.APP.version, undefined, 'the dummy app sets none');

            this.service.shouldResetCache();
            this.service.localCache.set('orders', { a: 1 });
            this.service.shouldResetCache();

            assert.strictEqual(this.service.localCache.get('orders'), undefined, 'cleared again');
        });
    });

    module('parseJSON', function () {
        test('it reports the status alongside the body', async function (assert) {
            const parsed = await this.service.parseJSON(response({ json: { ok: 1 }, status: 201, statusText: 'Created' }));

            assert.deepEqual(parsed, { statusText: 'Created', status: 201, ok: true, json: { ok: 1 } });
        });

        test('a compressed body is decompressed', async function (assert) {
            const original = { orders: [{ id: '1' }] };
            const text = JSON.stringify(compress(JSON.stringify(original)));

            const parsed = await this.service.parseJSON(response({ headers: { 'x-compressed-json': '1' }, text }));

            assert.deepEqual(parsed.json, original);
        });

        test('only the exact flag triggers decompression', async function (assert) {
            const parsed = await this.service.parseJSON(response({ headers: { 'x-compressed-json': '0' }, json: { plain: true } }));

            assert.deepEqual(parsed.json, { plain: true });
        });

        test('a failure is rewrapped with context', async function (assert) {
            const broken = response();
            broken.json = () => Promise.reject(new Error('bad json'));

            await assert.rejects(this.service.parseJSON(broken), /Error processing response: bad json/);
        });

        test('a non-ok response is still parsed rather than thrown', async function (assert) {
            const parsed = await this.service.parseJSON(response({ status: 422, statusText: 'Unprocessable', ok: false, json: { errors: ['Nope'] } }));

            assert.false(parsed.ok);
            assert.deepEqual(parsed.json.errors, ['Nope']);
        });
    });

    module('response helpers', function () {
        test('the filename comes from the content disposition', function (assert) {
            const res = response({ headers: { 'content-disposition': 'attachment; filename=report.csv' } });

            assert.strictEqual(this.service.getFilenameFromResponse(res), 'report.csv');
        });

        test('surrounding quotes are stripped', function (assert) {
            const res = response({ headers: { 'content-disposition': 'attachment; filename="my report.csv"' } });

            assert.strictEqual(this.service.getFilenameFromResponse(res), 'my report.csv');
        });

        test('without a disposition the default is used', function (assert) {
            assert.strictEqual(this.service.getFilenameFromResponse(response(), 'fallback.csv'), 'fallback.csv');
            assert.strictEqual(this.service.getFilenameFromResponse(response()), null);
        });

        test('the mime type is taken up to the first semicolon', function (assert) {
            const res = response({ headers: { 'content-type': 'text/csv; charset=utf-8' } });

            assert.strictEqual(this.service.getMimeTypeFromResponse(res), 'text/csv');
        });

        test('a content type without parameters is the mime type', function (assert) {
            const res = response({ headers: { 'content-type': 'text/csv' } });

            assert.strictEqual(this.service.getMimeTypeFromResponse(res, 'application/octet-stream'), 'text/csv');
        });

        test('without a content type the default is used', function (assert) {
            assert.strictEqual(this.service.getMimeTypeFromResponse(response(), 'text/plain'), 'text/plain');
            assert.strictEqual(this.service.getMimeTypeFromResponse(response()), null);
        });
    });

    module('bodies that are left out', function () {
        test('put, patch and delete each default their data to an empty body', async function (assert) {
            // post has always been tested this way; the other three verbs
            // declare the same default and never had it exercised.
            await this.service.put('orders/1');
            assert.deepEqual(JSON.parse(this.lastRequest()[2].body), {}, 'put');

            await this.service.patch('orders/1');
            assert.deepEqual(JSON.parse(this.lastRequest()[2].body), {}, 'patch');

            await this.service.delete('orders/1');
            assert.deepEqual(JSON.parse(this.lastRequest()[2].body), {}, 'delete');
        });
    });
});
