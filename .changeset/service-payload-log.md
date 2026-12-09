---
"timeline": patch
---

Service updates are now recorded in `~/Library/Logs/timeline/service-payloads.log`, one timestamped line each: which build every service start runs, including the bundled one, and each install's outcome: how long the new build took to report health, nothing newer to install, or a wait, failure or rejection.
