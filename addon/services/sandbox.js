import Service, { inject as service } from '@ember/service';
import { tracked } from '@glimmer/tracking';
import { getOwner } from '@ember/application';
import { isArray } from '@ember/array';
import { task } from 'ember-concurrency';

/**
 * The first test-mode API key in an `api-credentials` response, or null.
 *
 * @param {Object|Array} response
 * @returns {Object|null}
 */
export function firstApiCredential(response) {
    const records = isArray(response) ? response : (response?.api_credentials ?? response?.apiCredentials ?? response?.data ?? []);
    return isArray(records) && records.length ? records[0] : null;
}

/**
 * `sandbox` — the console's test mode (sandbox data).
 *
 * Test mode is a per-user option (`sandbox`). While it is on, every request
 * sends `Access-Console-Sandbox` (adapters/application.js, services/fetch.js),
 * so the server reads and writes the sandbox database instead of the live one,
 * and `Access-Console-Sandbox-Key` names the test API key in use (`testKey`).
 *
 * `toggle` is the one place the console switches it: the account menu and the
 * Developers → API keys page both call it. It sets the option, marks the body
 * (`sandbox-console`), drops what the store holds from the other environment,
 * picks the organization's first test key (when there is one and the person
 * may list keys) and refreshes the routes so every open window reloads.
 */
export default class SandboxService extends Service {
    @service currentUser;
    @service store;
    @service theme;
    @service fetch;
    @service abilities;
    @service notifications;

    /** Bumped on each switch, so `isEnabled` recomputes (the option store isn't tracked). */
    @tracked revision = 0;

    /** Whether the last switch on found no test API key. */
    @tracked hasNoTestKey = false;

    get router() {
        const owner = getOwner(this);
        return owner.lookup('service:host-router') ?? owner.lookup('service:router');
    }

    /** Whether the console is showing sandbox (test) data. */
    get isEnabled() {
        // eslint-disable-next-line no-unused-expressions
        this.revision;
        return this.currentUser.getOption('sandbox', false) === true;
    }

    /** The test API key requests name, or null. */
    get testKey() {
        // eslint-disable-next-line no-unused-expressions
        this.revision;
        return this.currentUser.getOption('testKey') ?? null;
    }

    /**
     * Switches test mode on or off; with no argument, flips it.
     *
     * @param {Boolean} [enabled]
     */
    @task({ drop: true }) *toggle(enabled) {
        const next = typeof enabled === 'boolean' ? enabled : !this.isEnabled;

        this.currentUser.setOption('sandbox', next);
        // A key from the other environment means nothing here.
        this.currentUser.setOption('testKey', null);
        this.hasNoTestKey = false;
        this.revision++;
        this.theme.setEnvironment();
        this.store.unloadAll();

        if (next) {
            const key = yield this.findTestKey();
            if (key) {
                this.currentUser.setOption('testKey', key);
            } else {
                // The server needs no key to show sandbox data: the header alone
                // switches it to the sandbox database. Without one the API has
                // nothing to send test data with, so say so.
                this.hasNoTestKey = true;
            }
            this.revision++;
        }

        yield this.router?.refresh();

        if (next && this.hasNoTestKey) {
            this.notifications.info('Test mode is on. This organization has no test API key yet; create one in Developers → API keys to send test data through the API.');
        }

        return next;
    }

    /**
     * Names the test API key requests send (null for none).
     *
     * @param {String|null} key
     */
    setTestKey(key = null) {
        this.currentUser.setOption('testKey', key || null);
        this.revision++;
    }

    /**
     * The id of the organization's first test API key (listed from the sandbox
     * database, as the API keys page lists them in test mode), or null when
     * there is none or the person may not list keys.
     *
     * @returns {Promise<String|null>}
     */
    async findTestKey() {
        if (this.abilities.cannot('developers list api-key')) {
            return null;
        }

        try {
            const response = await this.fetch.get('api-credentials', { limit: 1, sort: '-created_at' });
            const key = firstApiCredential(response);
            return key?.uuid ?? key?.id ?? null;
        } catch {
            return null;
        }
    }
}
