> v0.4.2 ~ "A runtime engine's config comes from the manifest"

---
## Highlights

- **A runtime engine now gets the config the API sends for it.** Each entry of the runtime manifest carries a `config`, and the console appended it as the engine's meta tag. The engine never read it: its bundle also ships a `config/environment-<hash>.js` with the built values, which is defined last and so won. The console now defines `<name>/config/environment` from the manifest entry before boot and requires it, and loader.js then ignores the bundle's own definitions.

  For an engine with nothing instance-specific in its config this changes nothing, since the manifest's config is the built one. It matters for an engine that reads values from the console build's environment in `config/environment.js` (an analytics key, a price id): ready-built console files have none of them, and registry-bridge 0.4.2 lets an instance add them to the manifest (`REGISTRY_RUNTIME_ENGINES_CONFIG`). See `docs/runtime-engines.md`.

---
## Upgrading

No changes needed. Releases built against 0.4.0 and 0.4.1 load on 0.4.2.

---
## Need help?
- [GitHub Discussions](https://github.com/fleetbase/fleetbase/discussions)
- [Discord](https://discord.gg/HnTqQ6zAVn)
---
