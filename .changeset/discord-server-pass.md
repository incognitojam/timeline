---
"timeline": minor
---

Discord servers take a `sync` setting: `frequent` servers are also checked every couple of minutes by the new **Discord Servers** sync source (off until enabled), and `off` servers stop syncing while keeping what is already stored. Change it with `PATCH /api/sync/sources/discord`.
