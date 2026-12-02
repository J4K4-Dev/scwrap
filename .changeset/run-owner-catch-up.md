---
"@scwrap/platform-cloudflare": patch
---

A Run owner that starts on the previous version right after a deploy now waits up to a minute for the new version instead of failing the Run as replaced; `GET /results/<id>/items` reads four chunks at a time, in order; and a platform rollback keeps the current `RUN_TOKENS`, `RUN_TOKEN_SHA256` and `GRANTS` instead of restoring the old ones.
