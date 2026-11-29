---
"timeline": patch
---

The service refuses API requests sent by another website's page, including a page on another localhost port, and requests addressed to a host name it doesn't answer on. A sync link on another site, for example, no longer starts a sync. Requests from Timeline's own web app, scripts and command-line tools that send no browser `Origin`, upload tokens and MCP clients work as before. Reaching the service under your own domain name needs that name in `[server] allowed_hosts` or `public_url`.
