---
"@scwrap/instance": patch
---

Warn with the reason when a sandboxed Run loses its owner's stop request. The Run keeps going as before, but the failure used to leave no trace, so nothing explained why a forced deploy did not stop it.
