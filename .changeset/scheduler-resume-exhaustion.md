---
"@bluecadet/launchpad-scheduler": patch
"@bluecadet/launchpad": patch
---

Resuming a running interval job now waits for the current dispatch to finish before scheduling another. Late cron results no longer restart a job that reached `maxAttempts` or overwrite its final error.
