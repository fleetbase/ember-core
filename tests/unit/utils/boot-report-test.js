import bootReport, { BOOT_RETRY, extensionLabel, waitToRetry } from '@fleetbase/ember-core/utils/boot-report';
import { module, test } from 'qunit';

module('Unit | Utility | boot-report', function (hooks) {
    hooks.beforeEach(function () {
        this.seen = [];
        this.listen = (event) => this.seen.push(event.detail);
        window.addEventListener('fleetbase:boot', this.listen);
    });

    hooks.afterEach(function () {
        window.removeEventListener('fleetbase:boot', this.listen);
    });

    test('it tells the start screen the step', function (assert) {
        bootReport('module', { name: 'Pallet', done: 1, total: 3 });

        assert.deepEqual(this.seen, [{ step: 'module', name: 'Pallet', done: 1, total: 3 }]);
    });

    test('a retry waits its delay out', async function (assert) {
        await waitToRetry(20);

        assert.deepEqual(this.seen, [{ step: 'account', offline: true, retryIn: 20 }]);
    });

    test('"Try now" ends the wait', async function (assert) {
        const startedAt = performance.now();
        const waiting = waitToRetry(1500);
        window.dispatchEvent(new CustomEvent(BOOT_RETRY));
        await waiting;

        assert.true(performance.now() - startedAt < 1000);
    });

    test('a package is named as people know it', function (assert) {
        assert.strictEqual(extensionLabel('@fleetbase/pallet-engine'), 'Pallet');
        assert.strictEqual(extensionLabel('@fleetbase/customer-portal-engine'), 'Customer Portal');
        assert.strictEqual(extensionLabel('@fleetbase/fleetops-engine'), 'Fleet-Ops');
        assert.strictEqual(extensionLabel('@acme/cold-chain'), 'Cold Chain');
    });
});
