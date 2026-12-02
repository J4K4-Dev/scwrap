---
"@scwrap/deploy": patch
---

`scwrap deployments` and `scwrap deploy --changed` no longer warn about Worker releases in the release Worker's shared isolate, and `--changed` no longer deploys them again: an instance now runs every Worker release in its own sandbox.
