---
"@scwrap/deploy": minor
---

An instance's `POST /builds` deploys what it built: `BuildRequest` takes `entry` and `deploy`, and `BuildStatus` answers the built Release's `scraper` id and revision and its `deployment`. `@scwrap/deploy/client` exports `bundleRelease`, the bundling step of `prepare`, which the instance's build uses too.
