---
"@scwrap/domain": patch
---

`Download.text` and `Download.json` no longer report `Blocked` for an ordinary page that carries Cloudflare's JavaScript detections script. Challenge pages still fail as `Blocked`.
