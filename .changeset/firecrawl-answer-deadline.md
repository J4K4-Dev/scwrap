---
"@scwrap/firecrawl": patch
---

Fail with `UpstreamDown` when Firecrawl sends its headers but does not finish the body within 2 minutes. The deadline covered only the headers, so a stalled answer kept the Run waiting until its own time limit.
