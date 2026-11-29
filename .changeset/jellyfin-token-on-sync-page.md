---
"timeline": minor
---

Set Jellyfin's server token on its Sync page instead of in the env file, with no restart. The page shows only whether a token is set and when, never the token. Timeline sends it only to the server it was entered for, and saving a different server address removes it. A `JELLYFIN_TOKEN` already in the env file keeps working and takes precedence; the page shows it as set there.
