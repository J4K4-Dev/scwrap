---
"@scwrap/client": minor
"@scwrap/deploy": minor
"@scwrap/instance": minor
---

Remove Cloud Build, build history, source downloads and `Scwrap.Releases`. Save any source you need before upgrading. Remove `Scwrap.Releases` and `instance.toolchain` references in the same upgrade, keeping `Scwrap.providers()` to preserve installed Releases. Build Collections with `scwrap build --out bundle.scwrap` and install the package with `scwrap install bundle.scwrap --name <installation>`, or use the GitHub Action. Collection paths coexist with original standalone IDs.
