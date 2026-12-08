---
"@scwrap/deploy": patch
---

`scwrap deploy` and `createDeployer` ask again when the instance answers 503 with `retry-after`, as it does with `not_served_yet` while a new deployment is installed but not served yet. They wait the seconds it names, up to 24 times, before they report the failure.
