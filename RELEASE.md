> v0.5.2 ~ "Sign in without a role"

---
## Fixed

- A user with no role in their organization can sign in again. The console accepted their password and two-factor code, then signed them straight back out: it could not load a user whose role was empty.

---
## Upgrading

- Nothing to change. `currentUser.role` is null for a user with no role; it was never set for one before, as they could not sign in.

---
## Need help?
- [GitHub Discussions](https://github.com/fleetbase/fleetbase/discussions)
- [Discord](https://discord.gg/HnTqQ6zAVn)
