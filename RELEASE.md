> v0.4.1 ~ "Runtime engines per organization"

---
## Highlights

- **A runtime engine can be scoped to organizations.** Until now every runtime engine was set up for everyone on the instance, because a runtime engine is installed for the whole instance. An API that ships its extensions for everyone and records installs per organization (Fleetbase Cloud) now sends `scope: "organization"` on each runtime manifest entry. `loadInstalledExtensions` then lists such an engine only when it is core, admin-configured or installed for the signed-in organization, the same rule as for engines built into the console.

  Entries without `scope` behave as before. The engine's routes are still mounted at boot either way; what changes is whether the extension is set up (its menus, widgets and hooks). See `docs/runtime-engines.md`.

---
## Upgrading

No changes needed. Releases built against 0.4.0 load on 0.4.1.

---
## Need help?
- [GitHub Discussions](https://github.com/fleetbase/fleetbase/discussions)
- [Discord](https://discord.gg/HnTqQ6zAVn)
---
