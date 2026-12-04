'use strict';

/**
 * Keep ember-intl out of lazy engines' vendor files.
 *
 * ember-engines leaves a shared addon out of a lazy engine when the engine's
 * instance of it and the host's return the same `cacheKeyForTree`. ember-intl
 * overrides that key and derives it from the engine it sits in, so the two
 * never match. Every lazy engine then builds ember-intl's whole addon tree
 * into its `engine-vendor.js`, and that tree holds the console's merged
 * translations (`ember-intl/translations`), not the engine's own strings.
 * loader.js ignores the copy, because the host defined the module first, but
 * it is built, shipped and downloaded with every engine.
 *
 * This stops the ember-intl instances under a lazy engine from building the
 * trees the host already provides. Their `app` tree stays: it re-exports the
 * helpers and the service into the engine's namespace.
 *
 * Call it in the console's ember-cli-build.js, after `new EmberApp(…)` and
 * before `app.toTree()`:
 *
 *     const dedupeEngineIntl = require('@fleetbase/ember-core/lib/dedupe-engine-intl');
 *     dedupeEngineIntl(app);
 */

const ADDON_NAME = 'ember-intl';

// `addon` holds the modules (and the merged translations); `public` holds the
// per-locale JSON files ember-intl writes when `publicOnly` is on.
const HOST_PROVIDED_TREES = new Set(['addon', 'public']);

function isLazyEngine(addon) {
    return Boolean(addon.lazyLoading && addon.lazyLoading.enabled === true);
}

/**
 * @param {Object} app the EmberApp (or anything with a `project` that has `addons`)
 * @returns {number} how many ember-intl instances were changed
 */
function dedupeEngineIntl(app) {
    const project = app?.project;
    const hostIntl = (project?.addons ?? []).find((addon) => addon.name === ADDON_NAME);
    if (!hostIntl) {
        return 0;
    }

    const changed = new Set();
    const visit = (parent, insideLazyEngine) => {
        for (const child of parent.addons ?? []) {
            const lazy = insideLazyEngine || isLazyEngine(child);

            if (child.name === ADDON_NAME && lazy && child !== hostIntl && !changed.has(child)) {
                const treeFor = child.treeFor;
                child.treeFor = function (name, ...rest) {
                    return HOST_PROVIDED_TREES.has(name) ? undefined : treeFor.call(this, name, ...rest);
                };
                changed.add(child);
            }

            visit(child, lazy);
        }
    };

    visit(project, false);

    return changed.size;
}

module.exports = dedupeEngineIntl;
module.exports.dedupeEngineIntl = dedupeEngineIntl;
module.exports.HOST_PROVIDED_TREES = HOST_PROVIDED_TREES;
