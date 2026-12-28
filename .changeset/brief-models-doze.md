---
"timeline": patch
---

The example LaunchAgent for the embeddings server now unloads the model after one idle minute instead of five, so it uses memory for less of the day. The first semantic search after a quiet minute waits for the model to load again. Existing installations keep their own copy's setting until you change it.
