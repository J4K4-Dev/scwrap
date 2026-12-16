---
"@scwrap/ai-cloudflare": patch
---

Fail when Workers AI sends its headers but does not finish the body within 30 seconds. The deadline covered only the headers, so a stalled answer kept the Run waiting until its own time limit. The stalled request is not sent again.
