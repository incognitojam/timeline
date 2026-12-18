---
timeline: patch
---

Discord sync jobs now share cooldowns and stop the current sync on a rate limit. Bot access checks and reaction backfills share a separate cooldown. If Discord rejects either credential, Timeline stops sending requests with it.
