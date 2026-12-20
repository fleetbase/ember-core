import { later } from '@ember/runloop';

/** The start screen asks not to wait for the module being set up. */
export const BOOT_SKIP = 'fleetbase:boot-skip';

/** The start screen asks to try the server again now. */
export const BOOT_RETRY = 'fleetbase:boot-retry';

/**
 * Tells the console's start screen what start-up is waiting for, as a `fleetbase:boot`
 * window event. Nothing listens once the console has started, nor in a console without
 * that start screen.
 *
 * @param {String} step `module`, `account`, `workspace` or `page`
 * @param {Object} [detail] `name`, `done`, `total`; `offline` with `retryIn` (ms); `state: 'failed'`
 */
export default function bootReport(step, detail = {}) {
    window.dispatchEvent(new CustomEvent('fleetbase:boot', { detail: { step, ...detail } }));
}

/**
 * Waits before asking the server again, and says so on the start screen. Its "Try now"
 * button ends the wait.
 *
 * @param {Number} delay In ms
 * @param {String} [step]
 * @return {Promise}
 */
export function waitToRetry(delay, step = 'account') {
    bootReport(step, { offline: true, retryIn: delay });

    return new Promise((resolve) => {
        const retry = () => {
            window.removeEventListener(BOOT_RETRY, retry);
            resolve();
        };
        window.addEventListener(BOOT_RETRY, retry);
        later(retry, delay);
    });
}

const ACRONYMS = { ai: 'AI', iam: 'IAM', vroom: 'VROOM', fleetops: 'Fleet-Ops', dev: 'Developers', 'registry-bridge': 'Extensions' };

/**
 * A package name as people know it: `@fleetbase/pallet-engine` is "Pallet".
 *
 * @param {String} packageName
 * @return {String}
 */
export function extensionLabel(packageName) {
    const name = String(packageName)
        .replace(/^@[^/]+\//, '')
        .replace(/-engine$/, '');

    return ACRONYMS[name] ?? name.replace(/(^|-)([a-z])/g, (match, dash, letter) => `${dash ? ' ' : ''}${letter.toUpperCase()}`);
}
