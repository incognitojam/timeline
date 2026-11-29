---
"timeline": patch
---

App-state backups, to the backup directory and offsite, no longer contain OAuth tokens for Monzo, Trakt, Swarm, Spotify, Google Health or Thriva. The live database and its tokens are unchanged. After restoring a backup, those sources need re-authorising, except Thriva, which signs in again by itself. Backups taken before this change still hold the tokens.
