---
"@scwrap/deploy": minor
"@scwrap/client": minor
---

Stream NDJSON to stdout in `scwrap run` and `scwrap results`, and expose `streamItems` alongside `readItems`. Share the bare-ID Runs API with the deployer, accept JSON account payloads sent as text/plain, and retry 503 responses only for positive whole-second Retry-After values.
