---
"@scwrap/instance": patch
---

The instance's builder Worker routes `/builds` requests with Effect's `HttpRouter` instead of matching paths and methods by hand. Requests and answers stay the same.
