---
"timeline": patch
---

Service updates are now recorded in `~/Library/Logs/timeline/service-payloads.log`, with UTC timestamps: which build every service start runs, including the bundled one, and why it passed over others, and each install's outcome: how long the new build took to report health, nothing newer to install, or a wait, failure or rejection.
