---
"@bluecadet/launchpad-content": patch
"@bluecadet/launchpad": patch
---

Skip version deletion and log a warning when Launchpad cannot identify the active directory from `manifest.json`. Check consumer leases after reading the manifest so renewals during that read count toward retention. A renewal after the lease check cannot cancel deletion.
