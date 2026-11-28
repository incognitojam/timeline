---
"timeline": minor
---

Agents connected to Timeline's MCP server can report a problem with its tools using `send_feedback`: what they were trying to do, what got in the way, and which tool. The tool's description, the connect-time instructions and `get_schema` tell them to send it at a dead end, after a reply they could not use or when they had to work around a tool, and not for calls that worked. Read-only tokens are offered it too. Each item is kept in `app-state.db` beside the session that sent it, so it can be read next to that session's calls; a session stores at most 10 items, and text over the limits is refused with the limit.
