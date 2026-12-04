---
"@scwrap/browser": patch
---

`browserRun` and `browserUse` typecheck when a project resolves `@scwrap/browser` from source with `moduleResolution: "Bundler"`, where `@cloudflare/playwright`'s own declarations resolve and no longer match its narrowed type.
