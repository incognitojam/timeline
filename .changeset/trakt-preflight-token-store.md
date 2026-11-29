---
"timeline": patch
---

Trakt syncs once it's authorised. Its check before each sync looked for tokens in `trakt.json`, while authorising saves them in the app-state database, so an install whose `trakt.json` held only the client ID and secret was told to authorise again forever. Client credentials set as `TRAKT_CLIENT_ID` and `TRAKT_CLIENT_SECRET` now count too, as they already did for the parser, and the command it suggests ends in `auth`.
