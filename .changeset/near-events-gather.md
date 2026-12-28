---
"timeline": patch
---

When an agent asks for the events around one event or a time, `get_context` now shows the nearest ones, before and after, and always includes the event itself. If the time window holds more than the limit, the reply gives separate cursors for earlier and later events. A time without a zone is read as UTC, as in the other tools.
