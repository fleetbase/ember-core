import { module, test } from 'qunit';
import fetchWithEarlyResponse, { takeEarlyResponse, EARLY_RESPONSE_AGE } from '@fleetbase/ember-core/utils/early-response';

const URL = 'https://api.test/int/v1/users/me';
const answer = (body, init) => Promise.resolve(new Response(JSON.stringify(body), init));

module('Unit | Utility | early-response', function (hooks) {
    hooks.beforeEach(function () {
        this.early = window.fleetbaseEarly;
        this.ask = (response, { token = null, at = Date.now() } = {}) => (window.fleetbaseEarly = { [URL]: { response, token, at } });
        this.asked = 0;
        this.request = () => {
            this.asked += 1;
            return answer('late');
        };
        this.get = async (token) => (await fetchWithEarlyResponse(URL, token ? { headers: { Authorization: `Bearer ${token}` } } : {}, this.request)).json();
    });

    hooks.afterEach(function () {
        window.fleetbaseEarly = this.early;
    });

    test('a request takes the early answer, once', async function (assert) {
        this.ask(answer('early'), { token: 'abc' });

        assert.strictEqual(await this.get('abc'), 'early');
        assert.strictEqual(await this.get('abc'), 'late');
        assert.strictEqual(this.asked, 1);
    });

    test('an empty query is the same address', async function (assert) {
        this.ask(answer('early'));
        assert.strictEqual(await (await takeEarlyResponse(`${URL}?`)).json(), 'early');
    });

    test('an answer that is of no use is asked for again', async function (assert) {
        this.ask(answer('error', { status: 503 }));
        assert.strictEqual(await this.get(), 'late', 'the server could not answer');

        this.ask(Promise.reject(new TypeError('offline')));
        assert.strictEqual(await this.get(), 'late', 'nobody answered');

        this.ask(answer('somebody else'), { token: 'abc' });
        assert.strictEqual(await this.get('xyz'), 'late', 'another person');

        this.ask(answer('signed in'), { token: 'abc' });
        assert.strictEqual(await this.get(), 'late', 'signed out since');

        this.ask(answer('old'), { at: Date.now() - EARLY_RESPONSE_AGE - 1 });
        assert.strictEqual(await this.get(), 'late', 'too long ago');
    });

    test('only a GET takes one, and a page that asked nothing works as before', async function (assert) {
        this.ask(answer('early'));
        assert.strictEqual(await (await fetchWithEarlyResponse(URL, { method: 'POST' }, this.request)).json(), 'late');

        window.fleetbaseEarly = undefined;
        assert.strictEqual(await this.get(), 'late');
    });

    test('without a request to fall back on, the early answer still serves', async function (assert) {
        this.ask(answer('early'));
        assert.strictEqual(await (await fetchWithEarlyResponse(URL)).json(), 'early');
    });
});
