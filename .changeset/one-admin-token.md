---
"@scwrap/instance": minor
"@scwrap/deploy": minor
"@scwrap/client": minor
---

An instance has one token of its own, the admin token, instead of a run token and a deployer token. It holds every role, so one `/mcp` connection with it gives every tool. Callers that only run Scrapers, such as the dashboard and `@scwrap/client`, get an access table entry with `run` instead.

Breaking:

- `Instance` takes `adminToken` instead of `runToken` and `deployerToken`, and returns `adminToken` instead of both. Its saved state keeps the old deployer token as the admin token.
- `SCWRAP_INSTANCE_DEPLOYER_TOKEN` is now `SCWRAP_INSTANCE_TOKEN`, for the `scwrap` CLI and the Stack. `SCWRAP_INSTANCE_RUN_TOKEN` is gone.
- The old run token stops working once the platform is upgraded. Before upgrading, add an access table entry with `run` on `*` for its callers; an entry may use the old run token's SHA-256 digest, so they keep the same token.
- The release Worker and the controller read the admin token's digest from `ADMIN_TOKEN_SHA256`, instead of `RUN_TOKEN_SHA256` and `DEPLOYER_TOKEN_SHA256`. A platform rollback past this release keeps the current admin token.
