---
"timeline": patch
---

OAuth tokens for Monzo, Trakt, Swarm, Spotify, Google Health and Thriva move out of `app-state.db` into the secret store beside the env file, on the service's first start after updating. App-state backups no longer contain live tokens. Backups taken earlier still do. Going back to an earlier build afterwards means authorizing these sources again.
