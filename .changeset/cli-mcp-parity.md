---
"@scwrap/deploy": minor
---

The CLI reaches what the MCP deploy tools already could: `scwrap builds deploy <buildId>` deploys a passed build, such as the one `scwrap check` now names, without building it again; `scwrap deployments history` lists what a rollback chooses from; and `scwrap deployments get <deploymentId>` reads one deployment. `createDeployer` gains `deployBuild`, `readHistory` and `readDeployment`.
