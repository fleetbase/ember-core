'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dedupeEngineIntl = require('../lib/dedupe-engine-intl');

/** An addon instance as ember-cli builds it, reduced to what the helper reads. */
function addon(name, { lazy, addons = [] } = {}) {
    const instance = {
        name,
        addons,
        calls: [],
        treeFor(tree) {
            this.calls.push(tree);
            return `${name}:${tree}`;
        },
    };
    if (lazy !== undefined) {
        instance.lazyLoading = { enabled: lazy };
    }
    return instance;
}

test('ember-intl under a lazy engine stops building the trees the host provides', () => {
    const hostIntl = addon('ember-intl');
    const direct = addon('ember-intl');
    const nested = addon('ember-intl');
    const engine = addon('@acme/widgets-engine', {
        lazy: true,
        addons: [direct, addon('@fleetbase/ember-ui', { addons: [addon('@fleetbase/ember-core', { addons: [nested] })] })],
    });

    const changed = dedupeEngineIntl({ project: { addons: [hostIntl, engine] } });

    assert.equal(changed, 2);
    for (const instance of [direct, nested]) {
        assert.equal(instance.treeFor('addon'), undefined);
        assert.equal(instance.treeFor('public'), undefined);
        assert.equal(instance.treeFor('app'), 'ember-intl:app', 'the re-exports into the engine namespace stay');
        assert.deepEqual(instance.calls, ['app'], 'the skipped trees are never built');
    }
});

test('the host instance and instances outside a lazy engine are left alone', () => {
    const hostIntl = addon('ember-intl');
    const underHostAddon = addon('ember-intl');
    const underEagerEngine = addon('ember-intl');
    const project = {
        addons: [hostIntl, addon('@fleetbase/ember-core', { addons: [underHostAddon] }), addon('@acme/eager-engine', { lazy: false, addons: [underEagerEngine] })],
    };

    assert.equal(dedupeEngineIntl({ project }), 0);
    for (const instance of [hostIntl, underHostAddon, underEagerEngine]) {
        assert.equal(instance.treeFor('addon'), 'ember-intl:addon');
    }
});

test('an instance shared by two engines is changed once, and a second call adds nothing', () => {
    const hostIntl = addon('ember-intl');
    const shared = addon('ember-intl');
    const project = {
        addons: [hostIntl, addon('@acme/a-engine', { lazy: true, addons: [shared] }), addon('@acme/b-engine', { lazy: true, addons: [shared] })],
    };

    assert.equal(dedupeEngineIntl({ project }), 1);
    assert.equal(shared.treeFor('addon'), undefined);
    assert.equal(shared.treeFor('app'), 'ember-intl:app');
});

test('a host without ember-intl, or no project at all, is a no-op', () => {
    const engineIntl = addon('ember-intl');
    const project = { addons: [addon('@acme/widgets-engine', { lazy: true, addons: [engineIntl] })] };

    assert.equal(dedupeEngineIntl({ project }), 0);
    assert.equal(engineIntl.treeFor('addon'), 'ember-intl:addon');
    assert.equal(dedupeEngineIntl({}), 0);
    assert.equal(dedupeEngineIntl(undefined), 0);
});
