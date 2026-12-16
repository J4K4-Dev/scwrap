# @scwrap/deploy

## 0.21.0

### Minor Changes

- 634391e: Keep original Collection source locally with `scwrap build --source-map-out`, then choose whether to send it with `scwrap install --source-map` or the GitHub Action's `upload-source: true`. Upgrade the instance before opting in. Default deployments and GitHub Release assets remain bundle-only.

### Patch Changes

- bb16aed: Limit automatic 503 retries to reads and deployments with a deployment ID. A retry can otherwise start a second Run or repeat an account change.
- Updated dependencies [634391e]
  - @scwrap/client@0.21.0
  - @scwrap/domain@0.21.0

## 0.20.0

### Minor Changes

- d47d752: Connect Surfsky, ScraperAPI and Oxylabs once per instance. Use Oxylabs Residential with ProxiedHttpClient, open interactive Surfsky and Oxylabs browsers, or request managed pages, ranked search results and schema-checked records. For static HTML with an Oxylabs Web Scraper API (Classic) user, choose `oxylabs-scraper` instead of the bearer-key `oxylabs-web`. Upgrade the instance before installing Releases that use the new connections.

  Use `Scrape.fetch` for static pages, `Scrape.render` for finished browser output and `Scrape.extract(url, schema)` for records. Each operation needs only its own provider Layer. Keep `Browser.open` or `Browser.openIn` for live pages. `firecrawlExtraction` uses your existing Firecrawl connection alongside `Firecrawl.scrape` and `Firecrawl.map`.

- d47d752: Remove Cloud Build, build history, source downloads and `Scwrap.Releases`. Save any source you need before upgrading. Remove `Scwrap.Releases` and `instance.toolchain` references in the same upgrade, keeping `Scwrap.providers()` to preserve installed Releases. Build Collections with `scwrap build --out bundle.scwrap` and install the package with `scwrap install bundle.scwrap --name <installation>`, or use the GitHub Action. Collection paths coexist with original standalone IDs.

### Patch Changes

- Updated dependencies [d47d752]
- Updated dependencies [d47d752]
  - @scwrap/domain@0.20.0
  - @scwrap/client@0.20.0

## 0.19.0

### Minor Changes

- 708a9b7: Build Collections locally and install or roll back complete packages from disk or GitHub Releases. Select nested folders in the typed client. Cloud Build remains available but is deprecated.

### Patch Changes

- Updated dependencies [708a9b7]
  - @scwrap/client@0.19.0
  - @scwrap/domain@0.19.0

## 0.18.0

### Minor Changes

- a37209e: Use plain Scraper names everywhere. The instance no longer resolves `owner/name` aliases or serves their HTTP routes, and the CLI no longer has `aliases clear`. Move any run history indexed under the old names before upgrading.

### Patch Changes

- Updated dependencies [953094a]
- Updated dependencies [a37209e]
  - @scwrap/domain@0.18.0
  - @scwrap/client@0.18.0

## 0.17.0

### Minor Changes

- 1604da5: Deploy multiple catalog Releases or `.ts` files in one Worker activation. The CLI checks up to four builds at once and deploys none if a check fails. The instance retries stale generations for both individual builds and batches. Upgrade the instance before using the CLI for batches.
- a4c187d: Drop Scraper ownership. A Scraper ID is now its plain name, the Definition's tag, in one list per instance, and every token sees, runs, reads and updates every Scraper; Runs, deploys and kept sources still record the token that made them. Upgrading the instance renames every `<owner>/<name>` Scraper to its name, keeping its history, sources and Runs, unless two installed Scrapers share a name. Old `<owner>/<name>` IDs keep resolving, on HTTP, MCP, the CLI and in `SCRAPER_SETTINGS`, until an admin runs `scwrap aliases clear`; they are deprecated and go away in 0.18.0.

  Removed: `scwrap share`, `scwrap fork`, `--owner` and `SCWRAP_OWNER`, `scwrap connect --share`, `scwrap disconnect --owner`, the `share_scraper` and `fork_scraper` MCP tools, the `owner` parameter of the deploy tools and of `POST /builds`, and `client.scraper(Definition, { owner })`, which now takes only the Definition. Connections all belong to the instance and every Scraper can use them. `@scwrap/client` calls `/scrapers/<id>`, so upgrade the instance before the client.

- 118a3e6: Stream NDJSON to stdout in `scwrap run` and `scwrap results`, and expose `streamItems` alongside `readItems`. Share the bare-ID Runs API with the deployer, accept JSON account payloads sent as text/plain, and retry 503 responses only for positive whole-second Retry-After values.

### Patch Changes

- Updated dependencies [a4c187d]
- Updated dependencies [118a3e6]
  - @scwrap/client@0.17.0
  - @scwrap/domain@0.17.0

## 0.16.0

### Minor Changes

- 5e3bb5d: The CLI reaches what the MCP deploy tools already could: `scwrap builds deploy <buildId>` deploys a passed build, such as the one `scwrap check` now names, without building it again; `scwrap deployments history` lists what a rollback chooses from; and `scwrap deployments get <deploymentId>` reads one deployment. `createDeployer` gains `deployBuild`, `readHistory` and `readDeployment`.
- 2da11de: `scwrap run <scraper-id> --input <json>` runs a Scraper, waits for it to end and prints its result record on standard error and its items on standard output as NDJSON; `scwrap results <resultId>` does the same for a Run started earlier. `createDeployer` gains `startRun`, `readResult` and `readItems`.
- 98229fb: A user forks a Scraper they may run into their own prefix as a private Scraper, such as `scwrap/flashscore` to `christof/flashscore`, with `scwrap fork`, the `fork_scraper` tool on `/mcp` or a `fork` command to `POST /deployments`. The fork runs the same Release at once on its owner's connections, keeps the original's source to edit and deploy, and records the Scraper and Release it came from as `forkedFrom`.
- 2acfa5d: `@scwrap/deploy/protocol` exports `ControllerApi` and `BuildsApi`, and `@scwrap/client/protocol` exports `RunsApi`: Effect `HttpApi` definitions of an instance's routes, with today's paths, bodies and status codes. `HttpApiClient.makeWith(BuildsApi, { baseUrl, httpClient })` gives a typed client; set the bearer token in `transformClient`. An error answer decodes to `{ code, error, reason?, status }`.

### Patch Changes

- dcbe3d3: `scwrap run`, `scwrap results` and `scwrap source` call the instance through `HttpApiClient` derived from `@scwrap/client`'s `RunsApi`, which `@scwrap/deploy` now depends on, so `errorStatus` has one definition, re-exported from `@scwrap/deploy/protocol`. The CLI sends an `<owner>/<name>` ID as `/scrapers/<owner>/<name>`, as `@scwrap/client` does, and a bare ID unchanged, so the instance answers it as it does for every caller. Run items stay NDJSON read by hand.
- 9e81150: The CLI's `createDeployer`, `@scwrap/client`'s `createClient` and the controller's `/mcp` tools call the instance through `HttpApiClient`, derived from `ControllerApi`, `BuildsApi` and `RunsApi`. Requests and answers stay the same, so older instances keep working. The bearer token, `redirect: "error"` and the wait on a 503 with `Retry-After` happen once in `transformClient`. The `/mcp` tools hand their requests to the controller in-process, as before. A refused CLI command quotes the instance's `{ code, error, reason }` answer; other fields of the error body are no longer printed.
- faf3f2c: `RunsApi` declares `GET /results/:resultId/items`, a Run's items as an `application/x-ndjson` byte stream, so `HttpApiClient` gives `runs.items({ params: { resultId } })`. `createClient` and the CLI read a Run's items through it; the request and answer are unchanged.
- Updated dependencies [9e81150]
- Updated dependencies [2acfa5d]
- Updated dependencies [faf3f2c]
  - @scwrap/client@0.16.0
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

- 278830d: Builds can be read after the fact. `GET /builds` lists a token's recent builds (the admin token sees every token's), and `GET /builds/<buildId>/log` returns a build's log: each step with its seconds, the bundle's size, the bundler's warnings, and for a build the build service broke, the step it stopped in and why. The deploy tools of `/mcp` add `list_builds` and `get_build_log`, the CLI adds `scwrap builds` and `scwrap builds log <buildId>`, and `createDeployer` adds `listBuilds` and `readBuildLog`. `@scwrap/deploy/protocol` exports `BuildSummary`, `BuildList` and `BuildLog`. A build whose step crashes now ends with its cause recorded instead of an opaque "Expected never".
- b86284e: `scwrap connections` and the connection entries the deployer client reads now say whether each connection holds a key (`keySet`) and when it was stored (`keySetAt`), never the key itself.
- 471fdf8: An instance keeps the source of every Release a build deploys, next to its artifact, and returns it to any token that may `read` the Scraper, so an agent or a person can fix a deployed Scraper instead of rewriting it:

  - `GET /scrapers/<id>/source` answers the `files` and `entry` the build was sent, the Release's identity, who deployed it, and `releases`, every Release of the Scraper whose source is kept. `?digest=` reads an earlier Release, such as a rollback target.
  - The `/mcp` tool `get_scraper_source` does the same for tokens with run tools, and the authoring guide tells agents to start a fix from it.
  - `scwrap source <scraper-id> [--digest <digest>] [--out <dir>]` prints the source or writes its files into a new directory. `createDeployer(...).readSource` and the `ScraperSource` schema in `@scwrap/deploy/protocol` back it.

  A Release deployed before this version has no kept source until it is deployed again; `scwrap deploy --changed` keeps the source of every catalog Release the instance already runs.

- 6d8c239: An instance has one token of its own, the admin token, instead of a run token and a deployer token. It holds every role, so one `/mcp` connection with it gives every tool. Callers that only run Scrapers, such as the dashboard and `@scwrap/client`, get an access table entry with `run` instead.

  Breaking:

  - `Instance` takes `adminToken` instead of `runToken` and `deployerToken`, and returns `adminToken` instead of both. Its saved state keeps the old deployer token as the admin token.
  - `SCWRAP_INSTANCE_DEPLOYER_TOKEN` is now `SCWRAP_INSTANCE_TOKEN`, for the `scwrap` CLI and the Stack. `SCWRAP_INSTANCE_RUN_TOKEN` is gone.
  - The old run token stops working once the platform is upgraded. Before upgrading, add an access table entry with `run` on `*` for its callers; an entry may use the old run token's SHA-256 digest, so they keep the same token.
  - The release Worker and the controller read the admin token's digest from `ADMIN_TOKEN_SHA256`, instead of `RUN_TOKEN_SHA256` and `DEPLOYER_TOKEN_SHA256`. A platform rollback past this release keeps the current admin token.

### Patch Changes

- 12b0665: `scwrap deploy` and `createDeployer` ask again when the instance answers 503 with `retry-after`, as it does with `not_served_yet` while a new deployment is installed but not served yet. They wait the seconds it names, up to 24 times, before they report the failure.
- @scwrap/domain@0.14.0

## 0.13.0

### Minor Changes

- bd84d89: `connectionKeyCheck(provider, secret)` in `@scwrap/deploy/protocol` names the request that checks a connection's key with its provider; `scwrap connect` and the instance's connection form share it. The deployer MCP adds `create_connection`, which answers a link where a person enters the key so it never passes through the agent, `get_connection_request` and `remove_connection`.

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

- d8e4bde: `scwrap connect workers-ai` checks the token against Workers AI on the connection's account, so an account-owned token is no longer refused.
- Updated dependencies [0626da5]
- Updated dependencies [64fa149]
  - @scwrap/domain@0.12.0

## 0.11.0

### Minor Changes

- 96f0bfd: Replace named run and deployer tokens with one access table applied at runtime. Each entry is one token's digest with rules giving `read`, `run` or `deploy` on Scraper IDs or prefixes such as `anna-*`. `scwrap access token`, `scwrap access apply` and `scwrap access show` manage it with the `default` deployer token, and the deployment routes show a token only the Scrapers it may deploy. `SCWRAP_INSTANCE_RUN_TOKENS` and `SCWRAP_INSTANCE_DEPLOYER_TOKENS` are gone: move each entry into an access table with `scwrap access token`, give it `run` or `deploy` on its old `scrapers` (or `*`), and apply it before upgrading the platform, or those tokens stop working.
- b616dc6: Remove uploading a client-built artifact, deprecated since 0.10.0: `createDeployer().deploy` is gone and `submit` takes only removal and rollback commands. An instance on this version refuses a `POST /deployments` with an `artifact` from outside with 400 `invalid_request`. Deploy from source with `createDeployer().build({ ...source, deploy: true })` or `scwrap deploy`; the instance typechecks and builds it.

### Patch Changes

- @scwrap/domain@0.11.0

## 0.10.0

### Minor Changes

- b2639cc: Deprecate uploading a client-built artifact: `createDeployer().deploy`, and `submit` with an `artifact`, are marked `@deprecated` and 0.11.0 removes them. Deploy from source with `createDeployer().build({ ...source, deploy: true })`, as `scwrap deploy` does; the instance typechecks and builds it. Until 0.11.0 the instance still installs an uploaded artifact and answers it with a `Deprecation` header. `submit` with a removal or rollback is unchanged.

### Patch Changes

- @scwrap/domain@0.10.0

## 0.9.0

### Minor Changes

- 98816fc: `scwrap check` and `scwrap deploy` build on the instance: the CLI sends each Release's source, its module plus the relative `.ts` files and workspace packages with `.ts` source it imports, to `POST /builds` and polls the build until it is deployed. The CLI no longer installs a local toolchain, and a journal now holds build requests instead of artifacts, so a journal written by an earlier CLI cannot be retried with this one. `@scwrap/deploy/client` exports `collectSource`, and `createDeployer` has `build`; `@scwrap/deploy/protocol` exports `buildSdks` and `allowedBuildImport`, and `BuildRequest` takes `force`. An instance also serves `/deploy-mcp`, an MCP server for the deployer token with `check_scraper`, `deploy_scraper` and `get_build`.
- 848ce4f: Instance builds allow the curated package `cheerio` 1.2.0 next to `effect` and the SDKs. `curatedBuildPackages` in `@scwrap/deploy/protocol` lists the curated packages and their pinned versions; every other npm package is still refused.
- c09bacb: An instance's `POST /builds` deploys what it built: `BuildRequest` takes `entry` and `deploy`, and `BuildStatus` answers the built Release's `scraper` id and revision and its `deployment`. `@scwrap/deploy/client` exports `bundleRelease`, the bundling step of `prepare`, which the instance's build uses too.
- 701163d: `@scwrap/deploy/protocol` exports `BuildRequest`, `BuildStatus` and `maxBuildSourceBytes`, the schemas of an instance's `POST /builds`, which typechecks a Scraper's source on the instance.
- 0477121: `scwrap-sdk.mjs` no longer exports `Crypto`, deprecated since 0.7.0 for Releases built against Effect 4.0; `sdk-contract.json` lists it under `removed`. Rebuild such a Release against Effect 4.2, which provides `SecureRandom` and `Digest` from `effect/crypto`.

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

### Minor Changes

- 7705869: `scwrap check <file.ts>` typechecks a one-file Scraper and `scwrap deploy <file.ts>` deploys the Release it exports by default, without a project: the CLI installs a toolchain once per version under `$XDG_CACHE_HOME/scwrap/toolchain` and refuses imports other than `effect` and the `@scwrap` SDKs. The CLI now depends on `@effect/platform-node-shared` 4.0.5 instead of `@effect/platform-node`, so `pnpm dlx @scwrap/deploy` runs without a workspace override, and `check` needs no instance URL or token.

### Patch Changes

- @scwrap/domain@0.7.0

## 0.6.0

### Patch Changes

- 34e6966: `scwrap deployments` and `scwrap deploy --changed` no longer warn about Worker releases in the release Worker's shared isolate, and `--changed` no longer deploys them again: an instance now runs every Worker release in its own sandbox.
- Updated dependencies [62fe26f]
  - @scwrap/domain@0.6.0
