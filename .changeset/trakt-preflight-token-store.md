---
"timeline": patch
---

Trakt syncs once it's authorised. Its check before each sync looked for tokens in `trakt.json`, while authorising saves them in the app-state database, so an install whose `trakt.json` held only the client ID and secret was told to authorise again forever.
