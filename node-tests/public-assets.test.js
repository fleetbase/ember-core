'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const addon = require('../index');

const HOST = { name: 'console' };

/** What `treeForPublic` returns for an instance of this addon under `parent`. */
function publicTreeUnder(parent, project) {
    return addon.treeForPublic.call({ ...addon, parent, project, _super: { treeForPublic: () => 'own public tree' } });
}

test('the console gets the socket client', () => {
    assert.notEqual(publicTreeUnder(HOST), 'own public tree');
});

test('an addon outside any lazy engine keeps the socket client', () => {
    assert.notEqual(publicTreeUnder({ name: 'eager-engine', lazyLoading: { enabled: false }, parent: HOST }), 'own public tree');
});

test('a lazy engine does not get a second copy, however deep the addon sits', () => {
    const engine = { name: 'lazy-engine', lazyLoading: { enabled: true }, parent: HOST };

    assert.equal(publicTreeUnder(engine), 'own public tree');
    assert.equal(publicTreeUnder({ name: '@fleetbase/ember-ui', parent: engine }), 'own public tree');
    assert.equal(publicTreeUnder({ name: 'lazy-engine', lazyLoading: true, parent: HOST }), 'own public tree');
});

test('only the instance the app depends on itself adds it', () => {
    const direct = { ...addon, parent: HOST, _super: { treeForPublic: () => 'own public tree' } };
    direct.project = { addons: [direct] };

    assert.notEqual(direct.treeForPublic(), 'own public tree');
    assert.equal(publicTreeUnder({ name: '@fleetbase/fleetops-data', parent: HOST }, direct.project), 'own public tree');
    assert.notEqual(publicTreeUnder({ name: '@fleetbase/fleetops-data', parent: HOST }, { addons: [{ name: '@fleetbase/fleetops-data' }] }), 'own public tree');
});
