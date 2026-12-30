---
"@scwrap/instance": patch
---

A connection that resets or times out while its answer is streaming no longer crashes the proxy relay. Only that request fails; other proxied requests in flight carry on.
