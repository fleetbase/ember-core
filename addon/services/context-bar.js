import Service, { inject as service } from '@ember/service';
import { tracked } from '@glimmer/tracking';
import { isArray } from '@ember/array';
import { singularize } from 'ember-inflector';

/**
 * Tones a context-bar chip may take. Anything else falls back to `info`.
 *
 * @type {String[]}
 */
export const CHIP_TONES = ['info', 'warn', 'ok', 'menu'];

/**
 * Routes that never produce a default crumb.
 *
 * @type {String[]}
 */
export const ROOT_ROUTES = ['application', 'console'];

const SUBSTATE = /(^|[._-])(loading|error)$/;

/** A route that shows one record (a details sheet or window, an edit form): its crumb names the record. */
const RECORD_ROUTE = /\.(details|edit)$/;

/** A route that creates a record: its crumb reads "New <the list's item>". */
const NEW_ROUTE = /\.new$/;

/** Words a route segment spells in lower case that read as acronyms: 'api-consumers' → 'API Consumers'. */
const ACRONYMS = { api: 'API', oauth: 'OAuth', sms: 'SMS', id: 'ID', url: 'URL', iam: 'IAM' };

/**
 * Turn the last segment of a route name into a label: 'order-configs' → 'Order Configs'.
 */
export function humanizeRouteSegment(routeName) {
    const segment = String(routeName).split('.').pop();
    return segment
        .split(/[-_]/)
        .filter(Boolean)
        .map((word) => ACRONYMS[word.toLowerCase()] ?? word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');
}

/**
 * The name of the record a route shows, from its resolved model: its name,
 * display name or title, else its public id. Null for anything else (a list,
 * a model not loaded yet).
 *
 * @param {*} model
 * @returns {String|null}
 */
export function recordLabel(model) {
    if (!model || typeof model !== 'object' || isArray(model)) {
        return null;
    }

    for (const key of ['name', 'display_name', 'title', 'public_id', 'internal_id']) {
        const value = typeof model.get === 'function' ? model.get(key) : model[key];
        if ((typeof value === 'string' && value.trim()) || typeof value === 'number') {
            return String(value).trim();
        }
    }

    return null;
}

/** "New" plus the singular of a list's label: 'Vehicles' → 'New Vehicle', 'Fuel Reports' → 'New Fuel Report'. */
function newLabel(listLabel) {
    if (!listLabel || typeof listLabel !== 'string') {
        return 'New';
    }

    const words = listLabel.trim().split(' ');
    const last = words.pop();
    return ['New', ...words, singularize(last)].join(' ');
}

function normalizeCrumb(crumb) {
    if (typeof crumb === 'string') {
        return { label: crumb };
    }

    if (!crumb || typeof crumb !== 'object' || !crumb.label) {
        return null;
    }

    const normalized = { label: crumb.label };
    for (const key of ['route', 'models', 'query', 'menu', 'split', 'tabTitle']) {
        if (crumb[key] !== undefined) {
            normalized[key] = crumb[key];
        }
    }

    return normalized;
}

function normalizeChip(chip) {
    if (typeof chip === 'string') {
        return { label: chip, tone: 'info' };
    }

    if (!chip || typeof chip !== 'object' || !chip.label) {
        return null;
    }

    return { ...chip, tone: CHIP_TONES.includes(chip.tone) ? chip.tone : 'info' };
}

function normalizeList(list, normalize) {
    return (isArray(list) ? list : []).map(normalize).filter(Boolean);
}

/**
 * ContextBarService
 *
 * Holds the canvas shell's context bar: breadcrumbs and status chips. Routes and
 * controllers set them with `setCrumbs()` / `setChips()`; when a route sets no
 * crumbs, they are derived from the current route tree, labelled with the title
 * of the menu item registered for each route (or the humanised route segment).
 *
 * Crumbs and chips set during a transition belong to the route being entered.
 * Anything set before it is cleared when the transition completes, so a page's
 * context never leaks into the next one. Query-param-only transitions keep them.
 *
 * Crumb: `{ label, route?, models?, query?, menu?, split?, tabTitle? }`
 *
 * A default crumb for a details or edit route names the record its model is
 * (DEV-123, not "Details"), a create route reads "New <item>" (New Vehicle),
 * and the crumbs of a record's inner pages (a sheet's tabs) title their
 * workspace tab with the record, so a window reads like the breadcrumb.
 * Chip:  `{ label, tone: 'info'|'warn'|'ok'|'menu' }`
 *
 * @class ContextBarService
 * @extends Service
 */
export default class ContextBarService extends Service {
    @service router;
    @service universe;

    @tracked _crumbs = null;
    @tracked _chips = [];
    @tracked _scopes = [];

    #transitioning = false;
    #crumbsSetInTransition = false;
    #chipsSetInTransition = false;
    #listening = false;

    constructor() {
        super(...arguments);
        this.#listen();
    }

    willDestroy() {
        super.willDestroy(...arguments);

        if (this.#listening) {
            this.router.off('routeWillChange', this, this.#onRouteWillChange);
            this.router.off('routeDidChange', this, this.#onRouteDidChange);
            this.#listening = false;
        }
    }

    /**
     * Crumbs for the current page: the ones a route set, else the defaults.
     *
     * @computed crumbs
     * @returns {Array<Object>}
     */
    get crumbs() {
        return this._crumbs ?? this.defaultCrumbs;
    }

    /**
     * Chips for the current page.
     *
     * @computed chips
     * @returns {Array<Object>}
     */
    get chips() {
        return this._chips;
    }

    /**
     * Whether the current crumbs were set explicitly rather than derived.
     *
     * @computed hasCustomCrumbs
     * @returns {Boolean}
     */
    get hasCustomCrumbs() {
        return this._crumbs !== null;
    }

    /**
     * Crumbs derived from the current route tree.
     *
     * @computed defaultCrumbs
     * @returns {Array<Object>}
     */
    get defaultCrumbs() {
        const chain = [];
        for (let info = this.router.currentRoute; info; info = info.parent) {
            chain.unshift(info);
        }

        const titles = this.#menuTitlesByRoute();
        const crumbs = [];
        const models = [];
        let record = null;

        for (const info of chain) {
            models.push(...Object.values(info.params ?? {}));

            const name = info.name;
            if (ROOT_ROUTES.includes(name) || name.endsWith('.index') || SUBSTATE.test(name)) {
                continue;
            }

            const titled = this.#virtualTitle(info) ?? titles.get(name) ?? titles.get(`${name}.index`);
            const crumb = { label: titled ?? this.#routeLabel(info, crumbs), route: name };
            if (models.length) {
                crumb.models = [...models];
            }

            // A page beneath a record (a details sheet's tab: Vehicle, Sensors, Events) keeps
            // its own crumb, but its tab and window are named by the record, not the tab.
            if (record && name.startsWith(`${record.route}.`)) {
                crumb.tabTitle = record.tabTitle ?? record.label;
            }

            crumbs.push(crumb);
            if (!titled && RECORD_ROUTE.test(name) && recordLabel(info.attributes)) {
                record = crumb;
            }

            const scope = this.#scopeCrumb(name);
            if (scope) {
                crumbs.push(scope);
            }
        }

        return crumbs;
    }

    /**
     * Add a crumb after a route's own crumb on every page beneath it: what an engine's pages are scoped to, such
     * as Storefront's active store (Storefront › Fleetbase Market › Products). The provider is read each time the
     * crumbs are, so it may return tracked state; it returns a crumb (a `menu` makes it a switcher) or null.
     *
     * @method registerScope
     * @param {String} routeName The route whose crumb the scope follows (e.g. `console.storefront`)
     * @param {Function} provider Returns `{ label, menu?, route?, models? }` or null
     * @returns {Function} Removes the scope
     */
    registerScope(routeName, provider) {
        const entry = { routeName, provider };
        this._scopes = [...this._scopes.filter((scope) => scope.routeName !== routeName), entry];
        return () => {
            this._scopes = this._scopes.filter((scope) => scope !== entry);
        };
    }

    /**
     * Set the crumbs for the current page. Pass null to go back to the defaults.
     *
     * @method setCrumbs
     * @param {Array<Object|String>|null} crumbs Crumbs (strings become `{ label }`)
     */
    setCrumbs(crumbs) {
        this._crumbs = crumbs === null || crumbs === undefined ? null : normalizeList(crumbs, normalizeCrumb);
        this.#crumbsSetInTransition = this.#transitioning;
    }

    /**
     * Set the chips for the current page.
     *
     * @method setChips
     * @param {Array<Object|String>} chips Chips (strings become `{ label, tone: 'info' }`)
     */
    setChips(chips) {
        this._chips = normalizeList(chips, normalizeChip);
        this.#chipsSetInTransition = this.#transitioning;
    }

    /**
     * Clear crumbs (back to defaults) and chips.
     *
     * @method clear
     */
    clear() {
        this._crumbs = null;
        this._chips = [];
    }

    // ============================================================================
    // Internals
    // ============================================================================

    #listen() {
        if (typeof this.router?.on !== 'function') {
            return;
        }

        this.router.on('routeWillChange', this, this.#onRouteWillChange);
        this.router.on('routeDidChange', this, this.#onRouteDidChange);
        this.#listening = true;
    }

    #onRouteWillChange(transition) {
        if (transition?.queryParamsOnly) {
            return;
        }

        this.#transitioning = true;
        this.#crumbsSetInTransition = false;
        this.#chipsSetInTransition = false;
    }

    #onRouteDidChange() {
        if (!this.#transitioning) {
            return;
        }

        this.#transitioning = false;

        if (!this.#crumbsSetInTransition) {
            this._crumbs = null;
        }

        if (!this.#chipsSetInTransition) {
            this._chips = [];
        }
    }

    /**
     * The label of a route no menu item names: the record a details or edit
     * route shows (its model's name), "New Vehicle" for a create route beneath
     * the Vehicles list, else the humanised route segment.
     */
    #routeLabel(info, crumbs) {
        const name = info.name;
        if (RECORD_ROUTE.test(name)) {
            const label = recordLabel(info.attributes);
            if (label) {
                return label;
            }
        }

        if (NEW_ROUTE.test(name)) {
            return newLabel(crumbs[crumbs.length - 1]?.label);
        }

        return humanizeRouteSegment(name);
    }

    #scopeCrumb(routeName) {
        const scope = this._scopes.find((entry) => entry.routeName === routeName);
        if (!scope) {
            return null;
        }
        try {
            return normalizeCrumb(scope.provider());
        } catch {
            return null;
        }
    }

    /**
     * The title of the menu item a virtual route renders (`console.admin.virtual`,
     * `console.virtual`, ...). Every extension page shares the route, so the
     * route alone names none of them: the item is the one whose slug is the
     * route's `slug` param, and whose view is the `view` query param when one is
     * given (an admin panel's items share the panel's slug), else the first.
     */
    #virtualTitle(info) {
        const slug = info?.params?.slug;
        if (!info?.name?.endsWith('.virtual') || !slug) {
            return null;
        }

        const view = info.queryParams?.view;
        const registries = this.universe.registryService?.registries;
        if (!registries) {
            return null;
        }

        let first = null;
        for (const section of registries.values()) {
            for (const item of section?.['menu-item'] ?? []) {
                if (item?.slug !== slug || !item.title || item._isShortcut) {
                    continue;
                }
                if (!view || item.view === view) {
                    return item.title;
                }
                first ??= item.title;
            }
        }

        return view ? first : null;
    }

    /**
     * Map of route name → title from every registered menu item, header items
     * winning over engine and admin items.
     */
    #menuTitlesByRoute() {
        const titles = new Map();
        const add = (item) => {
            if (item?.route && item.title && !item._isShortcut && !titles.has(item.route)) {
                titles.set(item.route, item.title);
            }
        };

        (this.universe.headerMenuItems ?? []).forEach(add);

        const registries = this.universe.registryService?.registries;
        if (registries) {
            for (const section of registries.values()) {
                (section?.['menu-item'] ?? []).forEach(add);
            }
            // A module's pages in its menu panels (the dock flyout's), e.g. a settings page's own name.
            for (const section of registries.values()) {
                (section?.['menu-panel'] ?? []).forEach((panel) => (panel?.items ?? []).forEach(add));
            }
        }

        return titles;
    }
}
