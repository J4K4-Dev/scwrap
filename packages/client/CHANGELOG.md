# @scwrap/client

## 0.21.0

### Minor Changes

- 634391e: Keep original Collection source locally with `scwrap build --source-map-out`, then choose whether to send it with `scwrap install --source-map` or the GitHub Action's `upload-source: true`. Upgrade the instance before opting in. Default deployments and GitHub Release assets remain bundle-only.

### Patch Changes

- @scwrap/domain@0.21.0

## 0.20.0

### Minor Changes

- d47d752: Remove Cloud Build, build history, source downloads and `Scwrap.Releases`. Save any source you need before upgrading. Remove `Scwrap.Releases` and `instance.toolchain` references in the same upgrade, keeping `Scwrap.providers()` to preserve installed Releases. Build Collections with `scwrap build --out bundle.scwrap` and install the package with `scwrap install bundle.scwrap --name <installation>`, or use the GitHub Action. Collection paths coexist with original standalone IDs.

### Patch Changes

- Updated dependencies [d47d752]
  - @scwrap/domain@0.20.0

## 0.19.0

### Minor Changes

- 708a9b7: Build Collections locally and install or roll back complete packages from disk or GitHub Releases. Select nested folders in the typed client. Cloud Build remains available but is deprecated.

### Patch Changes

- Updated dependencies [708a9b7]
  - @scwrap/domain@0.19.0

## 0.18.0

### Minor Changes

- a37209e: Use plain Scraper names everywhere. The instance no longer resolves `owner/name` aliases or serves their HTTP routes, and the CLI no longer has `aliases clear`. Move any run history indexed under the old names before upgrading.

### Patch Changes

- Updated dependencies [953094a]
  - @scwrap/domain@0.18.0

## 0.17.0

### Minor Changes

- a4c187d: Drop Scraper ownership. A Scraper ID is now its plain name, the Definition's tag, in one list per instance, and every token sees, runs, reads and updates every Scraper; Runs, deploys and kept sources still record the token that made them. Upgrading the instance renames every `<owner>/<name>` Scraper to its name, keeping its history, sources and Runs, unless two installed Scrapers share a name. Old `<owner>/<name>` IDs keep resolving, on HTTP, MCP, the CLI and in `SCRAPER_SETTINGS`, until an admin runs `scwrap aliases clear`; they are deprecated and go away in 0.18.0.

  Removed: `scwrap share`, `scwrap fork`, `--owner` and `SCWRAP_OWNER`, `scwrap connect --share`, `scwrap disconnect --owner`, the `share_scraper` and `fork_scraper` MCP tools, the `owner` parameter of the deploy tools and of `POST /builds`, and `client.scraper(Definition, { owner })`, which now takes only the Definition. Connections all belong to the instance and every Scraper can use them. `@scwrap/client` calls `/scrapers/<id>`, so upgrade the instance before the client.

- 118a3e6: Stream NDJSON to stdout in `scwrap run` and `scwrap results`, and expose `streamItems` alongside `readItems`. Share the bare-ID Runs API with the deployer, accept JSON account payloads sent as text/plain, and retry 503 responses only for positive whole-second Retry-After values.

### Patch Changes

- Updated dependencies [a4c187d]
  - @scwrap/domain@0.17.0

## 0.16.0

### Minor Changes

- 2acfa5d: `@scwrap/deploy/protocol` exports `ControllerApi` and `BuildsApi`, and `@scwrap/client/protocol` exports `RunsApi`: Effect `HttpApi` definitions of an instance's routes, with today's paths, bodies and status codes. `HttpApiClient.makeWith(BuildsApi, { baseUrl, httpClient })` gives a typed client; set the bearer token in `transformClient`. An error answer decodes to `{ code, error, reason?, status }`.
- faf3f2c: `RunsApi` declares `GET /results/:resultId/items`, a Run's items as an `application/x-ndjson` byte stream, so `HttpApiClient` gives `runs.items({ params: { resultId } })`. `createClient` and the CLI read a Run's items through it; the request and answer are unchanged.

### Patch Changes

- 9e81150: The CLI's `createDeployer`, `@scwrap/client`'s `createClient` and the controller's `/mcp` tools call the instance through `HttpApiClient`, derived from `ControllerApi`, `BuildsApi` and `RunsApi`. Requests and answers stay the same, so older instances keep working. The bearer token, `redirect: "error"` and the wait on a 503 with `Retry-After` happen once in `transformClient`. The `/mcp` tools hand their requests to the controller in-process, as before. A refused CLI command quotes the instance's `{ code, error, reason }` answer; other fields of the error body are no longer printed.
- @scwrap/domain@0.16.0

## 0.15.0

### Minor Changes

- f4e3651: An instance now has users. Each person gets their own tokens, and each Scraper belongs to a user and is private until its owner shares it. This replaces the access table.

  - Breaking: Scraper IDs are `<owner>/<name>`. A deploy goes under the deploying user's prefix, or under `--owner` / `SCWRAP_OWNER` / the `owner` MCP parameter. Instance Scrapers use the fixed prefix `scwrap/`; everyone runs them and only admins change them. Run URLs become `/scrapers/<owner>/<name>/run`.
  - Admins add a person with `scwrap users add <name>` or the `/mcp` tool `add_user`, which answers a one-time link to their first token, `<name>/default`. Users make and revoke their own tokens with `scwrap tokens create|revoke` or `create_token` / `revoke_token`. `scwrap users list` / `list_users` shows who a token is.
  - `scwrap share <id> private|run|edit` and `share_scraper` set who may run or also deploy a Scraper. A shared Scraper, like every `scwrap/` Scraper, uses only shared connections, so sharing one whose connection has no shared counterpart fails with `no_shared_connection`. Only admins share connections.
  - Breaking: `scwrap access token|show|apply` and the access table are gone. `scwrap users apply <file>` replaces the users table. An instance upgraded from an access table reads each entry as a user with the token `<entry>/default`.
  - Upgrading renames every installed Scraper to `scwrap/<id>` with sharing `run` and keeps its rollback history. The old bare IDs keep resolving until an admin runs `scwrap aliases clear`.
  - Breaking: `@scwrap/client`'s `client.scraper(definition, { owner })` calls `<owner>/<tag>`, `scwrap` unless given.

### Patch Changes

- @scwrap/domain@0.15.0

## 0.14.0

### Minor Changes

- 6d8c239: An instance has one token of its own, the admin token, instead of a run token and a deployer token. It holds every role, so one `/mcp` connection with it gives every tool. Callers that only run Scrapers, such as the dashboard and `@scwrap/client`, get an access table entry with `run` instead.

  Breaking:

  - `Instance` takes `adminToken` instead of `runToken` and `deployerToken`, and returns `adminToken` instead of both. Its saved state keeps the old deployer token as the admin token.
  - `SCWRAP_INSTANCE_DEPLOYER_TOKEN` is now `SCWRAP_INSTANCE_TOKEN`, for the `scwrap` CLI and the Stack. `SCWRAP_INSTANCE_RUN_TOKEN` is gone.
  - The old run token stops working once the platform is upgraded. Before upgrading, add an access table entry with `run` on `*` for its callers; an entry may use the old run token's SHA-256 digest, so they keep the same token.
  - The release Worker and the controller read the admin token's digest from `ADMIN_TOKEN_SHA256`, instead of `RUN_TOKEN_SHA256` and `DEPLOYER_TOKEN_SHA256`. A platform rollback past this release keeps the current admin token.

### Patch Changes

- @scwrap/domain@0.14.0

## 0.13.0

### Patch Changes

- @scwrap/domain@0.13.0

## 0.12.0

### Minor Changes

- 0626da5: Replace grants with connections: each provider's key is a connection on the instance, owned by the deploying token and optionally shared, and the front desk resolves the deployer's own connection, then the shared one, by name on every call.

  - `@scwrap/domain`: `Connection` services, one per provider, replace the `InstanceCredentials` Reference, which stays only for Releases built before. `Connection.local` provides them from the environment in scripts and tests. `Connections` is augmented by `scwrap-connections.d.ts`, so a connection name the token cannot reach is a type error.
  - Provider Layers require their connection and take its name: `browserRun({ connection })`, `browserUse({ connection, timeoutMinutes })` (replacing `browserUseWith`), `apifyProxy({ connection })`, `AiGateway.layerConfig({ gatewayId, connection })` and `firecrawl({ connection })`. `AiGateway.layerConfig` reads its account from the connection, not `CLOUDFLARE_ACCOUNT_ID`.
  - `@scwrap/deploy`: `Deployment.worker` leaves only connections unprovided. `scwrap connect <provider> [--name] [--share] [--set k=v]`, `scwrap connections [pull]` and `scwrap disconnect`; the deployer MCP adds `list_connections`. `scwrap secrets set` takes only `SCRAPER_SETTINGS`.
  - `@scwrap/client`: `GET /scrapers/<id>` no longer returns `grants`.

  Upgrading an instance: add the shared `default` connections (`scwrap connect <provider> --share`) before redeploying any Release, because the build typechecks against them. Releases already installed keep working on the old keys until then.

### Patch Changes

- Updated dependencies [0626da5]
- Updated dependencies [64fa149]
  - @scwrap/domain@0.12.0

## 0.11.0

### Patch Changes

- @scwrap/domain@0.11.0

## 0.10.0

### Minor Changes

- 133e6e0: `@scwrap/client/protocol` exports `ScraperDetails`, the answer of the new `GET /scrapers/<id>` route and the MCP `get_scraper` tool: a Release's identity, `deployedAt`, its input, output and error JSON Schemas, its grants and its maximum Run duration. `ScraperCatalog` entries carry an optional `deployedAt`.

### Patch Changes

- @scwrap/domain@0.10.0

## 0.9.0

### Patch Changes

- 282c31e: Point the docs links at https://scwrap.dev: every package's npm `homepage`, the package READMEs, and the `scwrap` CLI messages that name a docs page.
- Updated dependencies [282c31e]
  - @scwrap/domain@0.9.0

## 0.8.0

### Minor Changes

- 39ce9f6: The SDKs and the instance now share `effect` 4.2.0 instead of 4.0.5: move your `effect`, `@effect/*` and `@effect/platform-node-shared` override to 4.2.0, `@effect/tsgo` to 0.74.1 and the `playwright-core` override to 1.65.2. `scwrap-sdk.mjs` now also shares `Digest` and `SecureRandom` from `effect/crypto`, which replaced Effect's `Crypto` module in 4.1; it still exports `Crypto` for Releases built against Effect 4.0, deprecated and removed in a later version. `TextCaptchaSolver.fromDecisionModel` sends the captcha as a `Decision.Image` input field, as `effect/ai` 4.1 requires.

### Patch Changes

- Updated dependencies [39ce9f6]
  - @scwrap/domain@0.8.0

## 0.7.0

### Patch Changes

- @scwrap/domain@0.7.0

## 0.6.0

### Patch Changes

- a82f276: `ErrorBody` accepts an optional `reason`, the code a 503 `release_unavailable` answer now carries to say why the Release's sandbox could not load.
- Updated dependencies [62fe26f]
  - @scwrap/domain@0.6.0
