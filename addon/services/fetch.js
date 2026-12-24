import Service from '@ember/service';
import { tracked } from '@glimmer/tracking';
import { inject as service } from '@ember/service';
import { get, set } from '@ember/object';
import { isBlank } from '@ember/utils';
import { dasherize, underscore } from '@ember/string';
import { isArray } from '@ember/array';
import { singularize, pluralize } from 'ember-inflector';
import { task } from 'ember-concurrency';
import { storageFor } from 'ember-local-storage';
import { add, isAfter, parseISO } from 'date-fns';
import { decompress as decompressJson } from 'compress-json';
import config from 'ember-get-config';
import corslite from '../utils/corslite';
import getMimeType from '../utils/get-mime-type';
import download from '../utils/download';
import fetchWithEarlyResponse from '../utils/early-response';
import getUserOptions from '../utils/get-user-options';
import isEmptyObject from '../utils/is-empty-object';
import isObject from '../utils/is-object';
import fetch from 'fetch';
import { debug } from '@ember/debug';

/**
 * Prefix of the local-cache keys `cachedGet` stores responses under.
 *
 * @type {String}
 */
export const REQUEST_CACHE_PREFIX = 'request:';

/**
 * Longest serialized response `cachedGet` writes to localStorage (characters); a larger
 * one is cached in memory for the session only.
 *
 * @type {Number}
 */
export const MAX_PERSISTED_RESPONSE_LENGTH = 256 * 1024;

/**
 * Adds the response's HTTP status to a rejection as a non-enumerable `status`, unless it
 * has one already.
 */
function withResponseStatus(error, status) {
    if (error && typeof error === 'object' && error.status === undefined) {
        try {
            Object.defineProperty(error, 'status', { value: status, enumerable: false, configurable: true, writable: true });
        } catch (_) {
            // A frozen payload: rejected without a status.
        }
    }

    return error;
}

/* istanbul ignore if -- runs at import; whichever of adapters/application or services/fetch loads first sets the host, so the other can never enter */
if (isBlank(config.API.host)) {
    config.API.host = `${window.location.protocol}//${window.location.hostname}`;
}

export default class FetchService extends Service {
    /**
     * Creates an instance of FetchService.
     * @memberof FetchService
     */
    constructor() {
        super(...arguments);

        this.headers = this.getHeaders();
        this.host = get(config, 'API.host');
        this.namespace = get(config, 'API.namespace');
        this.#pruneLegacyCache();
    }

    /**
     * Mutable headers property.
     *
     * @var {Array}
     */
    @tracked headers;

    /**
     * Mutable namespace property.
     *
     * @var {String}
     */
    @tracked namespace;

    /**
     * Mutable host property.
     *
     * @var {String}
     */
    @tracked host;

    /**
     * Gets headers that should be sent with request.
     *
     * @return {Object}
     */
    getHeaders() {
        const headers = {};
        const isAuthenticated = this.session.isAuthenticated;
        const userId = this.session.data.authenticated.user;
        const userOptions = getUserOptions();
        const isSandbox = get(userOptions, `${userId}:sandbox`) === true;
        // See the note in adapters/application.js: `setOption` dasherizes, so
        // the stored key is `<user>:test-key`, not `<user>:testKey`.
        const testKey = get(userOptions, `${userId}:test-key`);

        headers['Content-Type'] = 'application/json';

        if (isAuthenticated) {
            headers['Authorization'] = `Bearer ${this.session.data.authenticated.token}`;
        }

        if (isAuthenticated && isSandbox) {
            headers['Access-Console-Sandbox'] = true;
        }

        if (isAuthenticated && !isBlank(testKey)) {
            headers['Access-Console-Sandbox-Key'] = testKey;
        }

        return headers;
    }

    /**
     * Updates headers property before making request.
     *
     * @return {FetchService}
     * @memberof FetchService
     */
    refreshHeaders() {
        this.headers = this.getHeaders();

        return this;
    }

    /**
     * Allows namespace to be set before making fetch request.
     *
     * @param {String} namespace
     * @return {FetchService}
     * @memberof FetchService
     */
    setNamespace(namespace) {
        this.namespace = namespace;

        return this;
    }

    /**
     * Allows host to be set before making fetch request.
     *
     * @param {String} host
     * @return {FetchService}
     * @memberof FetchService
     */
    setHost(host) {
        this.host = host;

        return this;
    }

    /**
     * Credentials
     *
     * @var {String}
     */
    credentials = 'include';

    /**
     * Inject the `store` service
     *
     * @var {Service}
     */
    @service store;

    /**
     * Inject the `session` service
     *
     * @var {Service}
     */
    @service session;

    /**
     * Inject the `currentUser` service
     *
     * @var {Service}
     */
    @service currentUser;

    /**
     * Inject the `notifications` service
     *
     * @var {Service}
     */
    @service notifications;

    /**
     * Local cache for some static requests
     *
     * @var StorageObject
     */
    @storageFor('local-cache') localCache;

    /**
     * Normalizes a model response from fetch to a ember data model
     *
     * @param  {Object} payload   A response from a network request
     * @param  {String} modelType The type of model to be normalized too
     *
     * @return {Model}            An ember model
     */
    normalizeModel(payload, modelType = null) {
        if (modelType === null) {
            const modelTypeKeys = Object.keys(payload);
            // `Object.keys` returns a plain array, which has no `firstObject`
            // once prototype extensions are off — this silently yielded
            // undefined, so the payload was returned unnormalized.
            modelType = modelTypeKeys.length ? modelTypeKeys[0] : false;
        }

        if (typeof modelType !== 'string') {
            return payload;
        }

        const type = dasherize(singularize(modelType));
        const pluralizedModelType = pluralize(underscore(modelType));

        if (isArray(payload)) {
            return payload.map((instance) => this.store.push(this.store.normalize(type, instance)));
        }

        if (isArray(payload[pluralizedModelType])) {
            return payload[pluralizedModelType].map((instance) => this.store.push(this.store.normalize(type, instance)));
        }

        if (isArray(payload[modelType])) {
            return payload[modelType].map((instance) => this.store.push(this.store.normalize(type, instance)));
        }

        if (!isBlank(payload) && isBlank(payload[modelType])) {
            return this.jsonToModel(payload, type);
        }

        return this.store.push(this.store.normalize(type, payload[modelType]));
    }

    /**
     * Normalizes a model response from a JSON object or string
     *
     * @param  {Object} payload   A response from a network request
     * @param  {String} modelType The type of model to be normalized too
     *
     * @return {Model}            An ember model
     */
    jsonToModel(attributes = {}, modelType) {
        if (typeof attributes === 'string') {
            attributes = JSON.parse(attributes);
        }

        const type = dasherize(modelType);
        const normalized = this.store.push(this.store.normalize(type, attributes));

        return normalized;
    }

    /**
     * Parses the JSON returned by a network request
     *
     * @param  {Object} response A response from a network request
     * @return {Object}          The parsed JSON, status from the response
     *
     * @return {Promise}
     */
    async parseJSON(response) {
        try {
            const compressedHeader = await response.headers.get('x-compressed-json');
            let json;

            if (compressedHeader === '1') {
                // Handle compressed json
                const text = await response.text();
                json = JSON.parse(text);
                json = decompressJson(json);
                json = JSON.parse(json);
            } else {
                // Handle regular json
                json = await response.json();
            }

            return {
                statusText: response.statusText,
                status: response.status,
                ok: response.ok,
                json,
            };
        } catch (error) {
            throw new Error('Error processing response: ' + error.message);
        }
    }

    /**
     * The base request method
     *
     * @param {String} path
     * @param {String} method
     * @param {Object} data
     * @param {Object} options
     *
     * @return {Promise}
     */
    request(path, method = 'GET', data = {}, options = {}) {
        const headers = Object.assign(this.getHeaders(), options.headers ?? {});
        const host = options.host ?? this.host;
        const namespace = options.namespace ?? this.namespace;
        const url = options.externalRequest === true ? path : [host, namespace, path].filter(Boolean).join('/');

        return new Promise((resolve, reject) => {
            const init = {
                method,
                mode: options.mode || 'cors',
                credentials: options.credentials || this.credentials,
                headers,
                ...data,
            };

            return fetchWithEarlyResponse(url, init, (...args) => fetch(...args))
                .then(this.parseJSON)
                .then((response) => {
                    if (response.ok) {
                        if (options.normalizeToEmberData) {
                            const normalized = this.normalizeModel(response.json, options.normalizeModelType);

                            if (typeof options.onSuccess === 'function') {
                                options.onSuccess(normalized);
                            }

                            return resolve(normalized);
                        }

                        if (typeof options.onSuccess === 'function') {
                            options.onSuccess(response.json);
                        }

                        return resolve(response.json);
                    }

                    // The HTTP status rides along on whatever is rejected (not enumerable, so a raw
                    // error payload serializes as before): callers can tell 401 from 5xx.
                    const fail = (error) => reject(withResponseStatus(error, response.status));

                    if (typeof options.onError === 'function') {
                        options.onError(response.json);
                    }

                    if (options.rawError) {
                        return fail(response.json);
                    }

                    if (isArray(response.json.errors)) {
                        // Decoded JSON is a plain array, so `firstObject` was
                        // undefined and every such error surfaced as the
                        // literal string "undefined".
                        return fail(new Error(response.json.errors[0] ?? response.statusText));
                    }

                    if (response.json.error && typeof response.json.error === 'string') {
                        return fail(new Error(response.json.error));
                    }

                    // error objects
                    if (response.json.error && isObject(response.json.error)) {
                        return fail(response.json.error);
                    }

                    if (response.json.message && typeof response.json.message === 'string') {
                        return fail(new Error(response.json.message));
                    }

                    return fail(response.json);
                })
                .catch(reject);
        });
    }

    /**
     * Makes a GET request with fetch
     *
     * @param {String} path
     * @param {Object} query
     * @param {Object} options
     *
     * @return {Promise}
     */
    get(path, query = {}, options = {}) {
        // handle if want to request from cache
        if (options.fromCache === true) {
            return this.cachedGet(...arguments);
        }

        const urlParams = !isEmptyObject(query) ? new URLSearchParams(query).toString() : '';

        return this.request(`${path}${urlParams ? '?' + urlParams : ''}`, 'GET', {}, options);
    }

    /**
     * Makes a GET request with fetch, but if the fetch is stored in local cache,
     * retrieve from storage to prevent unnecessary netwrok request
     *
     * Responses are cached per user, organization, path and query (two requests for
     * the same path with different `columns` are different responses). A response too
     * large for localStorage (`MAX_PERSISTED_RESPONSE_LENGTH`) is kept in memory for the
     * session only: the local-cache object is re-written whole on every change, so one
     * large entry slows every other write and can fill the origin's quota.
     *
     * @param {String} path
     * @param {Object} query
     * @param {Object} options
     *
     * @return {Promise}
     */
    cachedGet(path, query = {}, options = {}) {
        const cacheKey = this.requestCacheKey(path, query, { shared: options.sharedCache === true });
        const version = new Date().toISOString();

        const request = () => {
            delete options.fromCache;
            return this.get(path, query, options).then((response) => {
                this.#storeCachedResponse(cacheKey, response, version);

                return response;
            });
        };

        const cached = this.#readCachedResponse(cacheKey);
        if (!cached) {
            return request();
        }

        const expirationInterval = options.expirationInterval ?? 3;
        const expirationIntervalUnit = pluralize(options.expirationIntervalUnit ?? 'days');

        // Expire once the whole interval has passed since the cache version. (The
        // interval's unit component alone would read a month-old cache as 0 days old.)
        const shouldExpire = !cached.version || isAfter(new Date(), add(parseISO(cached.version), { [expirationIntervalUnit]: expirationInterval }));
        if (shouldExpire || options.clearData === true) {
            this.#forgetCachedResponse(cacheKey);
            return request();
        }

        if (options.normalizeToEmberData) {
            return Promise.resolve(this.normalizeModel(cached.data, options.normalizeModelType));
        }

        return Promise.resolve(cached.data);
    }

    /**
     * The cache key `cachedGet` stores a response under: the signed-in user and their
     * organization, the path, and the query with its keys sorted. A `shared` response (the
     * `sharedCache` option: the same for everyone, as lookups are) is stored once, unscoped.
     *
     * @param {String} path
     * @param {Object} query
     * @param {Object} options
     * @return {String}
     */
    requestCacheKey(path, query = {}, { shared = false } = {}) {
        const userId = shared ? 'shared' : (this.session?.data?.authenticated?.user ?? 'anon');
        const companyId = shared ? 'all' : (this.currentUser?.companyId ?? 'no-org');
        const params = !isEmptyObject(query)
            ? new URLSearchParams(
                  Object.keys(query)
                      .sort()
                      .map((key) => [key, query[key]])
              ).toString()
            : '';

        return `${REQUEST_CACHE_PREFIX}${userId}:${companyId}:${dasherize(path)}${params ? '?' + params : ''}`;
    }

    /**
     * Flushes every cached response for a path (any query, any user), in memory and in
     * localStorage.
     *
     * @param {string} path - The path for which the cache should be flushed.
     */
    flushRequestCache(path) {
        const pathKey = dasherize(path);
        const matches = (key) => {
            if (!key.startsWith(REQUEST_CACHE_PREFIX)) {
                return key === pathKey;
            }

            // request:<user>:<company>:<path>[?<query>]
            const rest = key.slice(REQUEST_CACHE_PREFIX.length).split(':').slice(2).join(':');
            return rest === pathKey || rest.startsWith(`${pathKey}?`);
        };

        for (const key of [...this.#memoryCache.keys()]) {
            if (matches(key)) {
                this.#memoryCache.delete(key);
            }
        }

        const stored = Object.keys(this.localCache.get('content') ?? {}).filter((key) => !key.endsWith('-version') && matches(key));
        stored.forEach((key) => this.#forgetCachedResponse(key));
    }

    /**
     * Responses cached this session, by cache key: `{ data, version }`. Holds every response,
     * including those too large to persist.
     *
     * @type {Map<String, Object>}
     */
    #memoryCache = new Map();

    #readCachedResponse(cacheKey) {
        if (this.#memoryCache.has(cacheKey)) {
            return this.#memoryCache.get(cacheKey);
        }

        const data = this.localCache.get(cacheKey);
        if (data === undefined || data === null) {
            return null;
        }

        const cached = { data, version: this.localCache.get(`${cacheKey}-version`) };
        this.#memoryCache.set(cacheKey, cached);

        return cached;
    }

    #storeCachedResponse(cacheKey, data, version) {
        this.#memoryCache.set(cacheKey, { data, version });

        let length;
        try {
            length = JSON.stringify(data)?.length ?? 0;
        } catch (_) {
            return;
        }

        if (length > MAX_PERSISTED_RESPONSE_LENGTH) {
            debug(`[fetch] Not persisting the ${cacheKey} response (${length} characters): it is cached for this session only.`);
            return;
        }

        try {
            this.localCache.setProperties({ [cacheKey]: data, [`${cacheKey}-version`]: version });
        } catch (error) {
            // Storage full: drop the entry again, or the in-memory copy ember-local-storage
            // keeps would make every later local-cache write fail too.
            debug(`[fetch] Could not persist the ${cacheKey} response: ${error.message}`);
            this.#forgetCachedResponse(cacheKey, { memory: false });
        }
    }

    #forgetCachedResponse(cacheKey, { memory = true } = {}) {
        if (memory) {
            this.#memoryCache.delete(cacheKey);
        }

        try {
            this.localCache.setProperties({ [cacheKey]: undefined, [`${cacheKey}-version`]: undefined });
        } catch (error) {
            debug(`[fetch] Could not remove the ${cacheKey} response: ${error.message}`);
        }
    }

    /**
     * Removes responses cached before keys carried the user, organization and query
     * (`lookup/countries`, ~5 MB with its unused `flag` column): nothing reads them now.
     * Runs once, when the service starts.
     */
    #pruneLegacyCache() {
        const content = this.localCache.get('content') ?? {};
        // Legacy keys were the bare dasherized path; app-cache keys carry `user:company:`.
        const legacy = Object.keys(content).filter((key) => !key.includes(':') && key.endsWith('-version') && content[key.slice(0, -'-version'.length)] !== undefined);
        if (legacy.length === 0) {
            return;
        }

        const removals = {};
        for (const versionKey of legacy) {
            removals[versionKey] = undefined;
            removals[versionKey.slice(0, -'-version'.length)] = undefined;
        }

        try {
            this.localCache.setProperties(removals);
        } catch (error) {
            debug(`[fetch] Could not prune legacy request cache: ${error.message}`);
        }
    }

    /**
     * Determines whether the cache should be reset by comparing the current version
     * of the console with the cached version. If they differ, the cache is cleared
     * and the new version is saved.
     */
    shouldResetCache() {
        const consoleVersion = this.localCache.get('console-version');

        if (!consoleVersion || consoleVersion !== config.APP.version) {
            this.localCache.clear();
            this.localCache.set('console-version', config.APP.version);
        }
    }

    /**
     * Makes a POST request with fetch
     *
     * @param {String} path
     * @param {Object} data
     * @param {Object} options
     *
     * @return {Promise}
     */
    post(path, data = {}, options = {}) {
        return this.request(path, 'POST', { body: JSON.stringify(data) }, options);
    }

    /**
     * Makes a PUT request with fetch
     *
     * @param {String} path
     * @param {Object} data
     * @param {Object} options
     *
     * @return {Promise}
     */
    put(path, data = {}, options = {}) {
        return this.request(path, 'PUT', { body: JSON.stringify(data) }, options);
    }

    /**
     * Makes a DELETE request with fetch
     *
     * @param {String} path
     * @param {Object} data
     * @param {Object} options
     *
     * @return {Promise}
     */
    delete(path, data = {}, options = {}) {
        return this.request(path, 'DELETE', { body: JSON.stringify(data) }, options);
    }

    /**
     * Makes a PATCH request with fetch
     * @param {String} path
     * @param {Object} data
     * @param {Object} options
     *
     * @return {Promise}
     */
    patch(path, data = {}, options = {}) {
        return this.request(path, 'PATCH', { body: JSON.stringify(data) }, options);
    }

    /**
     * Makes a upload request with fetch
     *
     * @param {String} path
     * @param {Array} files
     * @param {Object} options
     *
     * @return {Promise}
     */
    upload(path, files = [], options = {}) {
        const body = new FormData();
        files.forEach((file) => {
            body.append('file', file);
        });
        return this.request(path, 'POST', { body }, options);
    }

    /**
     * Sends request to routing service.
     *
     * @param {Array} coordinates
     * @param {Object} query
     * @param {String} service
     * @param {String} profile
     * @param {String} version
     */
    routing(coordinates, query = {}, options = {}) {
        let service = options?.service ?? 'trip';
        let profile = options?.profile ?? 'driving';
        let version = options?.version ?? 'v1';
        let host = options?.host ?? `https://${options?.subdomain ?? 'routing'}.fleetbase.io`;
        let route = coordinates.map((coords) => coords.join(',')).join(';');
        let params = !isEmptyObject(query) ? new URLSearchParams(query).toString() : '';
        let path = `${host}/${service}/${version}/${profile}/${route}`;
        let url = `${path}${params ? '?' + params : ''}`;

        return new Promise((resolve, reject) => {
            corslite(url, (container, xhr) => {
                if (!xhr || !xhr.response) {
                    reject(new Error('Request failed.'));
                    return;
                }

                let response = xhr.response;
                let isJson = typeof response === 'string' && response.startsWith('{');

                resolve(isJson ? JSON.parse(response) : response);
            });
        });
    }

    /**
     * Concurrency task to handle a file upload
     *
     * @void
     */
    @task({ enqueue: true, maxConcurrency: 3 }) *uploadFile(file, params = {}, callback, errorCallback) {
        const { queue } = file;
        const headers = this.getHeaders();

        // make sure this task runs once for this file in correct state
        // this can occur when the task is called twice when upload button exists inside upload dropzone
        if (['queued', 'failed', 'timed_out', 'aborted'].indexOf(file.state) === -1) return;

        // remove Content-Type header
        delete headers['Content-Type'];

        try {
            const upload = yield file
                .upload(`${get(config, 'API.host')}/${get(config, 'API.namespace')}/files/upload`, {
                    data: {
                        ...params,
                        file_size: file.size,
                    },
                    withCredentials: true,
                    headers,
                })
                .then((response) => response.json())
                .catch((error) => {
                    this.notifications.serverError(error, 'File upload failed.');

                    if (typeof errorCallback === 'function') {
                        errorCallback(error);
                    }
                });

            if (upload) {
                const model = this.store.push(this.store.normalize('file', upload.file));
                set(file, 'model', model);

                if (typeof callback === 'function') {
                    callback(model);
                }

                return model;
            }

            return null;
        } catch (error) {
            queue.remove(file);
            this.notifications.serverError(error, 'File upload failed.');

            if (typeof errorCallback === 'function') {
                errorCallback(error);
            }
        }
    }

    /**
     * Downloads blob of the request path to user
     *
     * @param {String} path
     * @param {Object} query
     * @param {Object} options
     *
     * @return {Promise}
     */
    download(path, query = {}, options = {}) {
        const headers = Object.assign(this.getHeaders(), options.headers ?? {});
        const method = options.method ?? 'GET';
        const credentials = options.credentials ?? this.credentials;
        const baseUrl = options.externalRequest === true ? '' : `${options.host ?? this.host}/${options.namespace || this.namespace}`;
        const isReadOnlyRequest = ['GET', 'HEAD'].includes(method.toUpperCase());
        const params = isReadOnlyRequest && !isEmptyObject(query) ? `?${new URLSearchParams(query).toString()}` : '';
        const body = !isReadOnlyRequest ? JSON.stringify(query) : {};
        const fetchOptions = {
            method,
            credentials,
            headers,
        };

        // Only supply body to fetch if not GET or HEAD request
        if (!isReadOnlyRequest) {
            fetchOptions.body = body;
        }

        return new Promise((resolve, reject) => {
            return fetch(`${baseUrl ? baseUrl + '/' : ''}${path}${params}`, fetchOptions)
                .then((response) => {
                    if (!response.ok) {
                        throw withResponseStatus(new Error(`Download failed (HTTP ${response.status})`), response.status);
                    }

                    options.fileName = this.getFilenameFromResponse(response, options.fileName);
                    options.mimeType = this.getMimeTypeFromResponse(response, options.mimeType);

                    if (!options.mimeType) {
                        options.mimeType = getMimeType(options.fileName);
                    }

                    return response;
                })
                .then((response) => response.blob())
                .then((blob) => resolve(download(blob, options.fileName, options.mimeType)))
                .catch((error) => {
                    reject(error);
                });
        });
    }

    getFilenameFromResponse(response, defaultFilename = null) {
        const contentDisposition = response.headers.get('content-disposition');
        let fileName = defaultFilename;

        // A name the caller asked for wins; the header only fills in when there is none.
        if (contentDisposition && !defaultFilename) {
            const results = /filename=(.*)/.exec(contentDisposition);

            if (isArray(results) && results.length > 1) {
                fileName = results[1];

                // clean fileName
                fileName = fileName.replaceAll('"', '');
            }
        }

        return fileName;
    }

    getMimeTypeFromResponse(response, defaultMimeType = null) {
        const contentType = response.headers.get('content-type');
        let mimeType = defaultMimeType;

        if (contentType) {
            // The media type is everything before the first parameter, if there are any:
            // `text/csv` and `text/csv; charset=utf-8` both mean `text/csv`.
            mimeType = contentType.split(';')[0].trim();
        }

        return mimeType;
    }

    fetchOrderConfigurations(params = {}) {
        return new Promise((resolve, reject) => {
            this.request('fleet-ops/order-configs/get-installed', params)
                .then((configs) => {
                    const serialized = [];

                    for (let i = 0; i < configs.length; i++) {
                        // `configs` is decoded JSON and `serialized` is a plain
                        // array literal; neither has the Ember array methods
                        // once prototype extensions are off.
                        const config = configs[i];
                        const normalizedConfig = this.store.normalize('order-config', config);
                        const serializedConfig = this.store.push(normalizedConfig);

                        serialized.push(serializedConfig);
                    }

                    resolve(serialized);
                })
                .catch((error) => {
                    reject(error);
                });
        });
    }
}
