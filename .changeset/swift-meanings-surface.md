---
"timeline": patch
---

Semantic search, in the web app and through the `semantic_search` MCP tool, no longer reads every event's full-size vector from disk, which took many seconds on a large index. The next `embeddings` syncs add compact copies of the vectors to `embeddings.db`, about a third of the vectors' size, and searches speed up once they finish. Results can differ slightly from before among events at almost the same distance.
