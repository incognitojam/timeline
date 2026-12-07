---
"timeline": minor
---

Add and edit inbox sources on the Sync page, with changes applied without a restart. Sources in `config.toml`'s `[inbox.sources.*]` are copied into Timeline's database on the first start after updating, keep working as before, and are edited on the Sync page from then on; the TOML sections are ignored after that.
