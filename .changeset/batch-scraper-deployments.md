---
"@scwrap/deploy": minor
"@scwrap/instance": minor
---

Deploy multiple catalog Releases or `.ts` files in one Worker activation. The CLI checks up to four builds at once and deploys none if a check fails. The instance retries stale generations for both individual builds and batches. Upgrade the instance before using the CLI for batches.
