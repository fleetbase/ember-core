> v0.4.3 ~ "Engine bundles without the console's translations"

---
## Highlights

- **A console build can keep its translations out of every lazy engine.** Each lazy engine's `engine-vendor.js` carried a full copy of `ember-intl/translations`, the console's merged strings for every locale: 7.7 MB per engine in console 0.9.2, 79,099 KB across its ten engines. The console never read the copies, because it defines the module itself first, but they were built, shipped and downloaded with each engine. The new build helper `lib/dedupe-engine-intl.js`, called once in the console's `ember-cli-build.js`, stops ember-intl under a lazy engine from building what the console already provides. The same ten files then come to 182 KB, and the console's `dist/` goes from 137,557 KB to 58,637 KB. `vendor.js` is unchanged.
- **A release built with `build-engine-release` drops the copy too.** The release builder removes `ember-intl/translations` from the release's copy of the engine bundle and logs it, so a release cut from a console build that does not call the helper is small as well. A vroom-engine 0.1.1 release went from a 7,892 KB vendor file to 30 KB, and from 2,824 KB to 496 KB as a tarball.

See "Keeping ember-intl out of engine bundles" in `docs/runtime-engines.md`.

---
## Upgrading

No changes needed. Releases built against 0.4.0, 0.4.1 and 0.4.2 load on 0.4.3. A release built with 0.4.3 needs nothing new from the console: the modules it leaves out are ones every console defines.

- A console gets the smaller build by calling the helper after `new EmberApp(…)`: `require('@fleetbase/ember-core/lib/dedupe-engine-intl')(app)`. Without the call it builds as before.
- A published extension keeps its size until it is built and published again with 0.4.3.

---
## Need help?
- [GitHub Discussions](https://github.com/fleetbase/fleetbase/discussions)
- [Discord](https://discord.gg/HnTqQ6zAVn)
---
