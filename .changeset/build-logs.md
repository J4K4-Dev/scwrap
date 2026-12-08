---
"@scwrap/deploy": minor
"@scwrap/instance": minor
---

Builds can be read after the fact. `GET /builds` lists a token's recent builds (the admin token sees every token's), and `GET /builds/<buildId>/log` returns a build's log: each step with its seconds, the bundle's size, the bundler's warnings, and for a build the build service broke, the step it stopped in and why. The deploy tools of `/mcp` add `list_builds` and `get_build_log`, the CLI adds `scwrap builds` and `scwrap builds log <buildId>`, and `createDeployer` adds `listBuilds` and `readBuildLog`. `@scwrap/deploy/protocol` exports `BuildSummary`, `BuildList` and `BuildLog`. A build whose step crashes now ends with its cause recorded instead of an opaque "Expected never".
