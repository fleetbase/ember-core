> v0.5.0 ~ "Services for the new window UI"

---
## New

- Workspace service: taskbar tabs, named workspaces, a pinned home tab, windows that snap and minimize, record windows, and split pages beside a tab.
- Dock and context-bar services, the context bar's crumbs named from menu items and records, and `registerScope` for an engine's own crumb.
- Backdrop registry and service for the shared map behind every page.
- Console lock: keeps every router, split panes included, to the pages left open while an account is locked.
- Sandbox service: switches test mode in one place.
- `registerAdminMenuPanel` merges an extension's items into a core panel with the same slug.
- Start-up reports what it is waiting for, and each extension's setup ends in one outcome: done, failed or skipped.

---
## Faster

- Requests reuse answers the console's page asked for while its scripts downloaded; `cachedGet` keys by user, organization, path and query; a `sharedCache` option stores a lookup once.
- Engines no longer carry their own socket client copy; organizations load alongside the current user, and boot no longer waits for the geo-IP lookup.

---
## Fixed

- An unreachable API no longer signs the console out, and a sign-out that fails takes its overlay away.
- A virtual route's crumb is its menu item's title, not "Virtual".
- Chat channels take the unread count the server reports.

---
## Quality

- Every file is covered at 100% (statements, branches, functions and lines); the new services ship with their tests.

---
## Upgrading

- Engines built for the window UI need `@fleetbase/ember-ui` 0.5.0 alongside this release.

---
## Need help?
- [GitHub Discussions](https://github.com/fleetbase/fleetbase/discussions)
- [Discord](https://discord.gg/HnTqQ6zAVn)
---
