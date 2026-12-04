---
"@scwrap/deploy": minor
---

`scwrap check` and `scwrap deploy` build on the instance: the CLI sends each Release's source, its module plus the relative `.ts` files and workspace packages with `.ts` source it imports, to `POST /builds` and polls the build until it is deployed. The CLI no longer installs a local toolchain, and a journal now holds build requests instead of artifacts, so a journal written by an earlier CLI cannot be retried with this one. `@scwrap/deploy/client` exports `collectSource`, and `createDeployer` has `build`; `@scwrap/deploy/protocol` exports `buildSdks` and `allowedBuildImport`, and `BuildRequest` takes `force`. An instance also serves `/deploy-mcp`, an MCP server for the deployer token with `check_scraper`, `deploy_scraper` and `get_build`.
