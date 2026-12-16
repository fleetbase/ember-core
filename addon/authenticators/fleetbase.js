import Base from 'ember-simple-auth/authenticators/base';
import { inject as service } from '@ember/service';
import { debug } from '@ember/debug';
import { later } from '@ember/runloop';
import getWithDefault from '../utils/get-with-default';

/**
 * Milliseconds to wait before each retry of `auth/session` when the server could not
 * answer (about 13 s in all: long enough for an API restart).
 *
 * @type {Number[]}
 */
export const RESTORE_RETRY_DELAYS = [1000, 2000, 4000, 6000];

/** Whether a failed request means the server rejected the token, not that it was unreachable. */
function isRejectedToken(error) {
    const status = Number(error?.status);
    return status === 401 || status === 403;
}

function wait(ms) {
    return new Promise((resolve) => later(resolve, ms));
}

export class AuthenticationError extends Error {
    constructor(message, code) {
        super(message);
        this.code = code;
    }

    getCode() {
        return this.code;
    }
}

export default class FleetbaseAuthenticator extends Base {
    /**
     * Inject the `fetch` service
     *
     * @var {Service}
     */
    @service fetch;

    /**
     * Inject the `session` service
     *
     * @var {Service}
     */
    @service session;

    /**
     * Restore session from server.
     *
     * Signs out (rejects) only when the server says the token is no longer valid: a 401 or
     * 403 from `auth/session`, or `restore: false`. A server that cannot answer (network
     * error, 5xx while the API restarts, 429) is asked again after `RESTORE_RETRY_DELAYS`;
     * if it still cannot answer, the stored session is kept, so a deploy or a brief outage
     * does not sign every open console out. The console's own boot (`users/me`) then decides
     * as before: it signs out if the user cannot be loaded, so the app is never left half
     * signed in.
     *
     * @param {object} data
     * @return {Promise}
     */
    async restore(data) {
        for (let attempt = 0; ; attempt++) {
            try {
                const response = await this.fetch.get(
                    'auth/session',
                    {},
                    {
                        headers: {
                            Authorization: `Bearer ${data.token}`,
                        },
                    }
                );

                if (response.restore === false) {
                    throw new AuthenticationError(response.error);
                }

                return response;
            } catch (error) {
                if (error instanceof AuthenticationError || isRejectedToken(error)) {
                    throw error;
                }

                if (attempt >= RESTORE_RETRY_DELAYS.length) {
                    debug(`[auth] Could not reach the server to restore the session (${error?.message}); keeping it.`);
                    return data;
                }

                await wait(RESTORE_RETRY_DELAYS[attempt]);
            }
        }
    }

    /**
     * Authenticates a users credentials
     *
     * @param {object} credentials
     * @param {boolean} remember
     * @param {string} path
     */
    authenticate(credentials = {}, remember = false, path = 'auth/login', options = {}) {
        return this.fetch.post(path, { ...credentials, remember }, options).then((response) => {
            if (response.errors) {
                const errorMessage = getWithDefault(response.errors, '0', 'Authentication failed!');
                const errorCode = getWithDefault(response, 'code');

                return Promise.reject(new AuthenticationError(errorMessage, errorCode));
            }

            return response;
        });
    }

    /**
     * Invalidates the current session
     *
     * @param {object} data
     */
    // eslint-disable-next-line no-unused-vars
    invalidate(data) {
        return this.fetch.post('auth/logout');
    }
}
