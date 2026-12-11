---
"@scwrap/instance": patch
---

Retry a Run with its original idempotency key after an interrupted handoff. Recover secret activation and connection changes after a controller restart. Deploying builds now return IDs scoped to the submitter and owner even when they reuse a compilation. Sharing checks use the connection layers constructed when the bundle loads instead of guessing from source text.
