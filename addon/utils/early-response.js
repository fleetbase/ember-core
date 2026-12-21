/**
 * The console's page asks the API what start-up needs (the engine list, the session, the user…)
 * while its scripts still download: the console's lib/boot-screen/boot-requests.js, which keeps
 * the answers in `window.fleetbaseEarly`. The code that makes such a request later takes the
 * answer from here instead, once. It behaves as if it had asked itself: an early request that
 * failed, is too old or was made for somebody else counts for nothing, and it asks again.
 */

/** How long, in ms, an early answer may stand in for a request. */
export const EARLY_RESPONSE_AGE = 120000;

/**
 * @param {String} url
 * @param {String|null} token the bearer token the request would be made with
 * @return {Promise<Response|null>|null} null when nothing was asked early; else resolves to
 *   the answer, or to null when it is of no use
 */
export function takeEarlyResponse(url, token = null) {
    const requests = typeof window === 'undefined' ? null : window.fleetbaseEarly;
    const key = String(url).replace(/\?$/, '');
    const request = requests?.[key];
    if (!request) {
        return null;
    }

    delete requests[key];
    if ((request.token ?? null) !== (token ?? null) || Date.now() - request.at > EARLY_RESPONSE_AGE) {
        return null;
    }

    return request.response.then(
        (response) => (response?.ok ? response : null),
        () => null
    );
}

/**
 * `fetch`, with the early answer to a GET when there is one.
 *
 * @param {String} url
 * @param {Object} options for fetch
 * @param {Function} [request] what to call when there is none
 * @return {Promise<Response>}
 */
export default function fetchWithEarlyResponse(url, options = {}, request = (...args) => fetch(...args)) {
    if ((options.method ?? 'GET').toUpperCase() !== 'GET') {
        return request(url, options);
    }

    const token = String(options.headers?.Authorization ?? options.headers?.authorization ?? '').replace(/^Bearer /, '');
    const early = takeEarlyResponse(url, token || null);
    return early ? early.then((response) => response ?? request(url, options)) : request(url, options);
}
