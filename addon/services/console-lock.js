import Service, { inject as service } from '@ember/service';
import { tracked } from '@glimmer/tracking';

/**
 * Routes outside the console that stay open whatever is locked: signing in and
 * out, setting up, joining an organization, and public pages.
 *
 * @type {String[]}
 */
export const OPEN_ROUTES = Object.freeze(['application', 'auth', 'catch', 'install', 'invite', 'oauth', 'onboard', 'virtual']);

/**
 * The locks themselves, one list per page. It lives at module level because a
 * split view's second pane is an application instance of its own, with its own
 * router and services: a lock set in one holds in both.
 */
class ConsoleLockState {
    @tracked locks = [];
}

export const consoleLockState = new ConsoleLockState();

/** Whether a route is `prefix` or beneath it. A loading or error substate belongs to its route. */
function isWithin(name, prefix) {
    return name === prefix || name.startsWith(`${prefix}.`) || name === `${prefix}_loading` || name === `${prefix}_error`;
}

/** The dynamic segments of a route and its parents, as strings. */
function paramValues(routeInfo) {
    const values = [];
    for (let info = routeInfo; info; info = info.parent) {
        values.push(...Object.values(info.params ?? {}).map(String));
    }
    return values;
}

/** Whether a page (`route` and its models) is one a lock leaves open. */
function isOpenTo(lock, route, models) {
    if (lock.routes.some((prefix) => isWithin(route, prefix))) {
        return true;
    }
    return route === lock.landing.route && lock.landing.models.every((model) => models.includes(model));
}

/**
 * ConsoleLockService
 *
 * Keeps an organization out of the console except for a few pages, e.g. one
 * whose subscription has ended, which may still reach its settings and billing.
 *
 *     consoleLock.lock('subscription', {
 *         routes: ['console.settings', 'console.account'],
 *         landing: { route: 'console.virtual', models: ['org-suspended'] },
 *         reason: 'Your subscription has ended',
 *     });
 *
 * While anything is locked, every router refuses the other pages and goes to
 * the lock's landing page instead: links, the back button, tabs and the split
 * view's own router alike. The shell reads `allows()` to grey out what would be
 * refused, and closes what needs no route: tabs, splits, the map behind the
 * page, record sheets and chat.
 *
 * It is what the interface shows, not what protects the data: the server
 * refuses the requests themselves.
 *
 * @class ConsoleLockService
 * @extends Service
 */
export default class ConsoleLockService extends Service {
    @service router;

    #listening = false;
    /** Locks this instance set, given back when it goes (a test's application, a split pane). */
    #own = new Set();
    /** The transition on its way, from `routeWillChange` until its page arrives. */
    #transition = null;

    constructor() {
        super(...arguments);

        if (typeof this.router?.on === 'function') {
            this.router.on('routeWillChange', this.#onRouteWillChange);
            this.router.on('routeDidChange', this.#onRouteDidChange);
            this.#listening = true;
        }
    }

    willDestroy() {
        super.willDestroy(...arguments);

        if (this.#listening) {
            this.router.off?.('routeWillChange', this.#onRouteWillChange);
            this.router.off?.('routeDidChange', this.#onRouteDidChange);
            this.#listening = false;
        }

        this.#own.forEach((id) => this.unlock(id));
    }

    /**
     * Whether any lock is set.
     *
     * @computed isLocked
     * @returns {Boolean}
     */
    get isLocked() {
        return consoleLockState.locks.length > 0;
    }

    /**
     * Why the console is locked, in words for the person: the first lock's.
     *
     * @computed reason
     * @returns {String|null}
     */
    get reason() {
        return consoleLockState.locks[0]?.reason ?? null;
    }

    /**
     * Lock the console to some pages. Locking again with the same id replaces
     * that lock. With several locks a page has to be open to all of them.
     *
     * @method lock
     * @param {String} id Whose lock it is
     * @param {Object} options
     * @param {Array<String>} options.routes Routes that stay open, with everything beneath them
     * @param {Object} options.landing `{ route, models }` where a refused page goes instead; always open
     * @param {String} [options.reason] Shown on what is greyed out
     */
    lock(id, { routes = [], landing, reason = null } = {}) {
        if (!id || !landing?.route) {
            throw new Error('consoleLock.lock requires an id and a landing route.');
        }

        const existing = consoleLockState.locks.some((lock) => lock.id === id);
        if (!existing) {
            this.#own.add(id);
        }

        const lock = { id, routes: [...routes], landing: { route: landing.route, models: (landing.models ?? []).map(String) }, reason };
        consoleLockState.locks = existing ? consoleLockState.locks.map((other) => (other.id === id ? lock : other)) : [...consoleLockState.locks, lock];
        this.enforce();
    }

    /**
     * @method unlock
     * @param {String} id The id given to `lock`
     */
    unlock(id) {
        this.#own.delete(id);
        if (consoleLockState.locks.some((lock) => lock.id === id)) {
            consoleLockState.locks = consoleLockState.locks.filter((lock) => lock.id !== id);
        }
    }

    /**
     * Whether a page may be opened.
     *
     * @method allows
     * @param {String} route Route name
     * @param {Array} [models] Its dynamic segments
     * @returns {Boolean}
     */
    allows(route, models = []) {
        return this.#refusing(route, models) === null;
    }

    /**
     * Leave the page on screen, or the one on its way, if it is not open. Runs
     * when a lock is set and whenever a page arrives, so a page that was already
     * loading when the lock came is not kept.
     *
     * @method enforce
     */
    enforce() {
        const pending = this.#transition;
        if (pending && pending.isActive !== false && !pending.isAborted) {
            // Allowed or not, `routeDidChange` asks again once it arrives.
            this.#refuse(pending.to, pending);
            return;
        }

        const page = this.router?.currentRoute;
        if (page?.name) {
            this.#refuse(page);
        }
    }

    /** The first lock that keeps a page shut, or null. */
    #refusing(route, models = []) {
        if (typeof route !== 'string' || !this.isLocked || OPEN_ROUTES.some((open) => isWithin(route, open)) || route === 'loading' || route === 'error') {
            return null;
        }

        const values = models.map((model) => String(model?.id ?? model));
        return consoleLockState.locks.find((lock) => !isOpenTo(lock, route, values)) ?? null;
    }

    /** Go to the landing page instead of `page`, if it is shut. Returns whether it was. */
    #refuse(page, transition = null) {
        const lock = this.#refusing(page.name, paramValues(page));
        if (!lock) {
            return false;
        }

        transition?.abort();
        this.#transition = null;
        const { route, models } = lock.landing;
        const current = this.router.currentRoute;
        const isThere = current?.name === route && models.every((model) => paramValues(current).includes(model));
        if (!isThere) {
            this.router.transitionTo(route, ...models);
        }
        return true;
    }

    #onRouteWillChange = (transition) => {
        if (!transition?.to || transition.isAborted) {
            return;
        }

        this.#transition = transition;
        this.#refuse(transition.to, transition);
    };

    #onRouteDidChange = () => {
        this.#transition = null;
        this.enforce();
    };
}
