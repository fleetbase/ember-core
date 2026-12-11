import { module, test } from 'qunit';
import { setupTest } from 'dummy/tests/helpers';
import { settled } from '@ember/test-helpers';
import { inertClientMethods } from 'dummy/tests/helpers/stub-socketcluster';

/**
 * `listen` resolves with a handle that stops one listener without closing the
 * channel for everyone else on it (#113).
 *
 * The fake client models what matters from socketcluster-client: every
 * `subscribe(name)` returns a new channel object, all channel objects of one
 * name share one stream, each `createConsumer()` is a separate reader of it,
 * and `close()` ends every reader of that name.
 */
function fakeConsumer(id, onKill) {
    const queue = [];
    let waiting = null;
    let done = false;

    const settle = (packet) => {
        const resolve = waiting;
        waiting = null;
        resolve(packet);
    };

    const consumer = {
        id,
        push(value) {
            if (waiting) {
                settle({ value, done: false });
            } else {
                queue.push(value);
            }
        },
        kill() {
            done = true;
            onKill(consumer);
            if (waiting) {
                settle({ value: undefined, done: true });
            }
        },
        next() {
            if (queue.length) {
                return Promise.resolve({ value: queue.shift(), done: false });
            }
            if (done) {
                return Promise.resolve({ value: undefined, done: true });
            }
            return new Promise((resolve) => (waiting = resolve));
        },
        return() {
            consumer.kill();
            return Promise.resolve({ value: undefined, done: true });
        },
        [Symbol.asyncIterator]() {
            return consumer;
        },
    };

    return consumer;
}

function fakeClient() {
    const readers = new Map();
    const readersOf = (name) => readers.get(name) ?? readers.set(name, new Set()).get(name);
    let nextId = 1;

    const client = {
        ...inertClientMethods(),
        subscribed: [],
        closed: [],
        publish(name, message) {
            for (const reader of readersOf(name)) {
                reader.push(message);
            }
        },
        subscribe(name) {
            client.subscribed.push(name);
            return {
                name,
                createConsumer() {
                    const consumer = fakeConsumer(nextId++, (killed) => readersOf(name).delete(killed));
                    readersOf(name).add(consumer);
                    return consumer;
                },
                listener() {
                    return { once: () => Promise.resolve() };
                },
                killOutputConsumer(id) {
                    [...readersOf(name)].find((reader) => reader.id === id)?.kill();
                },
                getOutputConsumerStatsList() {
                    return [...readersOf(name)].map((reader) => ({ id: reader.id }));
                },
                close() {
                    client.closed.push(name);
                    [...readersOf(name)].forEach((reader) => reader.kill());
                },
            };
        },
    };

    return client;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

module('Unit | Service | socket (channel handles)', function (hooks) {
    setupTest(hooks);

    hooks.beforeEach(function () {
        const testContext = this;

        this.originalClient = window.socketClusterClient;
        window.socketClusterClient = {
            create() {
                testContext.client = fakeClient();
                return testContext.client;
            },
        };

        this.service = this.owner.factoryFor('service:socket').create();
    });

    hooks.afterEach(function () {
        window.socketClusterClient = this.originalClient;
    });

    test('listen resolves with an open handle for the channel', async function (assert) {
        const handle = await this.service.listen('chat.1', () => {});

        assert.strictEqual(handle.channelId, 'chat.1');
        assert.false(handle.closed);
        assert.strictEqual(typeof handle.close, 'function');

        await settled();
        assert.strictEqual(handle.channel.name, 'chat.1', 'the channel is on the handle once subscribed');
    });

    test('closing one handle leaves other listeners on the same channel running', async function (assert) {
        const tray = [];
        const window_ = [];
        const trayHandle = await this.service.listen('chat.1', (message) => tray.push(message));
        await this.service.listen('chat.1', (message) => window_.push(message));
        await settled();

        this.client.publish('chat.1', 'first');
        await flush();

        assert.true(trayHandle.close());
        this.client.publish('chat.1', 'second');
        await flush();

        assert.deepEqual(tray, ['first'], 'the closed listener stops');
        assert.deepEqual(window_, ['first', 'second'], 'the other listener keeps receiving');
        assert.deepEqual(this.client.closed, [], 'the channel stays open');
        assert.strictEqual(this.service.channels.length, 1, 'only the closed listener is untracked');
    });

    test('closing the last handle on a channel closes the channel', async function (assert) {
        const handle = await this.service.listen('chat.1', () => {});
        await settled();

        handle.close();

        assert.deepEqual(this.client.closed, ['chat.1']);
        assert.deepEqual(this.service.channels, []);
    });

    test('a reader outside the service keeps the channel open', async function (assert) {
        const handle = await this.service.listen('chat.1', () => {});
        await settled();
        this.service.instance().subscribe('chat.1').createConsumer();

        handle.close();

        assert.deepEqual(this.client.closed, []);
    });

    test('closing before the subscription is made cancels it', async function (assert) {
        const received = [];
        const handle = await this.service.listen('chat.1', (message) => received.push(message));

        handle.close();
        await settled();

        assert.deepEqual(this.client.subscribed, [], 'nothing was subscribed');
        assert.deepEqual(this.service.channels, []);
    });

    test('a handle closes once', async function (assert) {
        const handle = await this.service.listen('chat.1', () => {});
        await settled();

        assert.true(this.service.closeChannel(handle));
        assert.false(handle.close());
        assert.true(handle.closed);
        assert.false(this.service.closeChannel(null), 'no handle is a no-op');
    });

    test('closeChannels still closes every channel, from any caller', async function (assert) {
        await this.service.listen('chat.1', () => {});
        await this.service.listen('order.2', () => {});
        await settled();

        this.service.closeChannels();

        assert.deepEqual(this.client.closed, ['chat.1', 'order.2']);
    });

    test('a channel without consumers of its own stops calling back once closed', async function (assert) {
        // Older or stand-in clients whose channels are only async iterables: the
        // handle stops the callback and closes the channel itself.
        const plain = fakeConsumer(0, () => {});
        plain.name = 'chat.1';
        plain.listener = () => ({ once: () => Promise.resolve() });
        plain.closed = 0;
        plain.close = () => plain.closed++;
        this.client.subscribe = () => plain;

        const received = [];
        const handle = await this.service.listen('chat.1', (message) => received.push(message));
        await settled();

        plain.push('first');
        await flush();
        handle.close();
        plain.push('second');
        await flush();

        assert.deepEqual(received, ['first']);
        assert.strictEqual(plain.closed, 1, 'the channel is closed');
    });
});
