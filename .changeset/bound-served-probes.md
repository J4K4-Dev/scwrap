---
"@scwrap/instance": patch
---

Answer 503 `not_served_yet` after 30 seconds even when a probe of the release Worker never answers. The limit was checked only between probes, so one stuck probe held the deploy request open.
