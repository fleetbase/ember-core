import { module, test } from 'qunit';
import { setupTest } from 'dummy/tests/helpers';
import Service from '@ember/service';
import { settled } from '@ember/test-helpers';

const COUNTRIES = [
    { name: 'United States', cca2: 'US', flag: '🇺🇸', emoji: '🇺🇸', languages: { eng: 'English' } },
    { name: 'France', cca2: 'FR', flag: '🇫🇷', emoji: '🇫🇷', languages: { fra: 'French' } },
];

module('Unit | Service | language', function (hooks) {
    setupTest(hooks);

    hooks.beforeEach(function () {
        this.localeChangedCallbacks = [];
        this.posted = [];
        this.gets = [];
        this.countriesResponse = Promise.resolve(COUNTRIES);

        const testContext = this;

        this.owner.register(
            'service:intl',
            class extends Service {
                locales = ['en-us', 'fr-fr'];
                primaryLocale = 'en-us';
                setLocale(locale) {
                    if (testContext.download) {
                        return testContext.download.then((switched) => {
                            if (switched !== false) {
                                this.primaryLocale = locale;
                            }
                            return switched;
                        });
                    }
                    this.primaryLocale = locale;
                    testContext.localeChangedCallbacks.forEach((callback) => callback());
                }
                onLocaleChanged(callback) {
                    testContext.localeChangedCallbacks.push(callback);
                }
            }
        );

        this.owner.register(
            'service:fetch',
            class extends Service {
                get(...args) {
                    testContext.gets.push(args);
                    return testContext.countriesResponse;
                }
                post(uri, payload) {
                    testContext.posted.push({ uri, payload });
                    return Promise.resolve({});
                }
            }
        );
    });

    test('it seeds locales and the current locale from intl', async function (assert) {
        const service = this.owner.lookup('service:language');
        await settled();

        assert.deepEqual(service.locales, ['en-us', 'fr-fr']);
        assert.strictEqual(service.currentLocale, 'en-us');
    });

    test('countries are one shared, cached lookup without the flag column', async function (assert) {
        this.owner.lookup('service:language');
        await settled();

        const [path, query, options] = this.gets[0];
        assert.strictEqual(path, 'lookup/countries');
        assert.deepEqual(query.columns, ['name', 'cca2', 'emoji', 'languages'], 'no flag: its SVG markup made the response ~5 MB');
        assert.true(options.fromCache);
        assert.true(options.sharedCache, 'the same for everyone, so stored once');
        assert.strictEqual(options.expirationInterval, 1);
        assert.strictEqual(options.expirationIntervalUnit, 'week');
    });

    test('it builds an available locale map from the country lookup', async function (assert) {
        const service = this.owner.lookup('service:language');
        await settled();

        assert.deepEqual(service.countries, COUNTRIES);
        assert.strictEqual(service.availableLocales['en-us'].cca2, 'US');
        assert.strictEqual(service.availableLocales['fr-fr'].cca2, 'FR');
    });

    test('it exposes languages with their locale attached', async function (assert) {
        const service = this.owner.lookup('service:language');
        await settled();

        const languages = service.languages;
        assert.strictEqual(languages.length, 2);
        assert.deepEqual(languages.map((entry) => entry.locale).sort(), ['en-us', 'fr-fr']);
        assert.strictEqual(languages.find((entry) => entry.locale === 'en-us').language, 'English');
    });

    test('it skips locales with no matching country', async function (assert) {
        this.owner.register(
            'service:intl',
            class extends Service {
                locales = ['en-us', 'xx-zz'];
                primaryLocale = 'en-us';
                setLocale() {}
                onLocaleChanged() {}
            }
        );

        const service = this.owner.lookup('service:language');
        await settled();

        assert.strictEqual(service.availableLocales['xx-zz'], undefined);
        assert.strictEqual(service.languages.length, 1, 'unmatched locales are left out of the language list');
    });

    test('getLanguage and hasLanguage find a language by name', async function (assert) {
        const service = this.owner.lookup('service:language');
        await settled();

        assert.strictEqual(service.getLanguage('English').locale, 'en-us');
        assert.true(service.hasLanguage('English'));
        assert.strictEqual(service.getLanguage('Klingon'), null);
        assert.false(service.hasLanguage('Klingon'));
    });

    test('getLanguage honours a custom property', async function (assert) {
        const service = this.owner.lookup('service:language');
        await settled();

        assert.strictEqual(service.getLanguage('FR', { prop: 'cca2' }).locale, 'fr-fr');
    });

    test('changeLocale updates intl and persists the choice', async function (assert) {
        const service = this.owner.lookup('service:language');
        await settled();

        service.changeLocale('fr-fr');
        await settled();

        assert.strictEqual(service.currentLocale, 'fr-fr');
        assert.deepEqual(this.posted, [{ uri: 'users/locale', payload: { locale: 'fr-fr' } }]);
    });

    test('a language that downloads keeps the choice', async function (assert) {
        this.download = Promise.resolve(true);
        const service = this.owner.lookup('service:language');
        await settled();

        service.changeLocale('fr-fr');
        await this.download;
        await settled();

        assert.strictEqual(service.currentLocale, 'fr-fr');
    });

    test('a language that cannot be downloaded leaves the console in the one it was in', async function (assert) {
        this.download = Promise.resolve(false);
        const service = this.owner.lookup('service:language');
        await settled();

        service.changeLocale('fr-fr');
        assert.strictEqual(service.currentLocale, 'fr-fr', 'chosen at once');
        await this.download;
        await settled();

        assert.strictEqual(service.currentLocale, 'en-us', 'back to the language intl still has');
        assert.deepEqual(this.posted, [{ uri: 'users/locale', payload: { locale: 'fr-fr' } }]);
    });

    test('it survives a failing country lookup', async function (assert) {
        this.countriesResponse = Promise.reject(new Error('network down'));

        const service = this.owner.lookup('service:language');
        await settled();

        assert.deepEqual(service.availableLocales, {}, 'the locale map stays empty rather than throwing');
        assert.deepEqual(service.languages, []);
    });
});
