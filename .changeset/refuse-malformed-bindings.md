---
"@scwrap/instance": patch
---

Refuse a platform release whose Worker `bindings` are not a list with a 400 deployment error before sending anything to Cloudflare. It used to crash the bootstrap or the secret change with an uncaught schema error.
