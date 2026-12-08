---
"timeline": patch
---

MCP clients are told which search fits a question: semantic search for a half-remembered topic (when embeddings are configured), keyword search for keywords and names, and SQL for counting, grouping and joins. `get_schema` shows a keyword search over a date range with the full-text index in place of a slow `LIKE` on title and content.
