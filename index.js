'use strict';
const Funnel = require('broccoli-funnel');
const MergeTrees = require('broccoli-merge-trees');
const path = require('path');

/**
 * Istanbul instrumentation for this addon's own `addon/` tree, so coverage
 * reflects the addon source rather than only the dummy app.
 *
 * ember-cli-code-coverage is a devDependency and is only ever needed while
 * running this repository's own test suite, so it is resolved lazily behind the
 * same env var it keys off. Consumers of the published addon never load it.
 */
function coverageBabelPlugins() {
    if (process.env.COVERAGE !== 'true') {
        return [];
    }

    // eslint-disable-next-line n/no-unpublished-require -- dev-only, guarded above
    return require('ember-cli-code-coverage').buildBabelPlugin();
}

/**
 * Whether the app gets the socket client from another instance of this addon.
 *
 * ember-cli makes one instance for every addon and engine that depends on this one, and the
 * console loads one copy, from its /assets. A copy inside a lazy engine is listed in the
 * engine's assets and downloaded with it, and never used. An instance further down adds none
 * either when the app depends on this addon itself: ember-cli caches the public files of an
 * addon such as fleetops-data once, and would give every engine the app's.
 */
function isProvidedElsewhere(addon) {
    for (let parent = addon.parent; parent; parent = parent.parent) {
        if (parent.lazyLoading === true || (parent.lazyLoading && parent.lazyLoading.enabled === true)) {
            return true;
        }
    }

    const direct = (addon.project?.addons ?? []).find(({ name }) => name === addon.name);

    return Boolean(direct) && direct !== addon;
}

module.exports = {
    name: require('./package').name,

    options: {
        babel: {
            plugins: [...coverageBabelPlugins()],
        },
    },

    isDevelopingAddon: function () {
        return true;
    },

    included: function (app) {
        this._super.included.apply(this, arguments);
        app.options = app.options || {};

        if (app.options['ember-simple-auth'] !== undefined) {
            app.options['ember-simple-auth'].useSessionSetupMethod = true;
        } else {
            app.options['ember-simple-auth'] = {
                useSessionSetupMethod: true,
            };
        }

        if (app.options['ember-cli-notifications'] !== undefined) {
            app.options['ember-cli-notifications'].autoClear = true;
            app.options['ember-cli-notifications'].clearDuration = 1000 * 3.5;
        } else {
            app.options['ember-cli-notifications'] = {
                autoClear: true,
                clearDuration: 1000 * 3.5,
            };
        }
    },

    treeForPublic: function () {
        const publicTree = this._super.treeForPublic.apply(this, arguments);

        if (isProvidedElsewhere(this)) {
            return publicTree;
        }

        const trees = [];

        trees.push(
            new Funnel(path.dirname(require.resolve('socketcluster-client')), {
                files: ['socketcluster-client.min.js'],
                destDir: 'assets',
                allowEmpty: true,
            })
        );

        // Merge the addon tree with the existing tree
        return publicTree ? new MergeTrees([publicTree, ...trees], { overwrite: true }) : new MergeTrees([...trees], { overwrite: true });
    },
};
