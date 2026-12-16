---
"@scwrap/deploy": patch
---

Limit automatic 503 retries to reads and deployments with a deployment ID. A retry can otherwise start a second Run or repeat an account change.
