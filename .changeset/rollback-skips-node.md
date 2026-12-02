---
"@scwrap/platform-cloudflare": patch
---

A Release rollback skips recorded Node release identities, which an instance no longer runs, keeps their `nodeDigest` in the rollback history, and says in its 404 which Node revisions it skipped.
