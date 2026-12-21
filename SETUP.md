# LeadsReply external status monitor

Public uptime monitor and status page for LeadsReply, hosted on GitHub (independent of Cloudflare).

Checks every 5 minutes:
- https://leadsreply.app/api/health (must return 200 with ok=true, env=production, d1=true)
- https://leadsreply.app/ (must return 200 and the LeadsReply page)
- https://staging.leadsreply.app/api/health (must return 200 with ok=true, env=staging, d1=true)

A failure is retried twice (20 s apart) before it counts as down.

This repository contains only public URLs and monitoring code. No secrets.
