---
"timeline": minor
---

The Mac app can run a newer service placed in `~/.local/share/timeline/service-payloads/current` without reinstalling the app, built with `bun run build:service --payload`. It falls back to the bundled service when the payload needs a newer app or fails to start three times, and the menu shows the service build when it differs from the app's.
