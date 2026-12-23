---
"@bluecadet/launchpad-monitor": patch
"@bluecadet/launchpad": patch
---

Keep the persistent controller running when `monitor start` follows `monitor stop` by reusing its in-process PM2 daemon. Repeated starts now skip apps that PM2 reports as online. Use `monitor restart` to replace running apps.
