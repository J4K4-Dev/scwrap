---
"@scwrap/instance": patch
---

`remove_scraper` and `rollback_scraper` on `/mcp` work for `<owner>/<name>` IDs without an explicit `deploymentId`: the key they derive no longer contains the `/`, which the instance refused as invalid deployment data.
