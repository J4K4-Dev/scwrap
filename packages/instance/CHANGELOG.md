# @scwrap/instance

## 0.21.0

### Minor Changes

- 634391e: Keep original Collection source locally with `scwrap build --source-map-out`, then choose whether to send it with `scwrap install --source-map` or the GitHub Action's `upload-source: true`. Upgrade the instance before opting in. Default deployments and GitHub Release assets remain bundle-only.

### Patch Changes

- 697aeb9: Answer 503 `not_served_yet` after 30 seconds even when a probe of the release Worker never answers. The limit was checked only between probes, so one stuck probe held the deploy request open.
- 428115d: Say why a Run owner could not stop a leftover browser session: its retry warning now carries the provider's refusal or the defect.
- e3af51e: Refuse a platform release whose Worker `bindings` are not a list with a 400 deployment error before sending anything to Cloudflare. It used to crash the bootstrap or the secret change with an uncaught schema error.
- c074115: Accept HTTPS as well as WSS endpoints for secure browser upgrades. Keep rejecting unencrypted connections.
- c2f8155: Warn with the reason when a sandboxed Run loses its owner's stop request. The Run keeps going as before, but the failure used to leave no trace, so nothing explained why a forced deploy did not stop it.
- Updated dependencies [634391e]
- Updated dependencies [bb16aed]
  - @scwrap/deploy@0.21.0

## 0.20.0

### Minor Changes

- d47d752: Connect Surfsky, ScraperAPI and Oxylabs once per instance. Use Oxylabs Residential with ProxiedHttpClient, open interactive Surfsky and Oxylabs browsers, or request managed pages, ranked search results and schema-checked records. For static HTML with an Oxylabs Web Scraper API (Classic) user, choose `oxylabs-scraper` instead of the bearer-key `oxylabs-web`. Upgrade the instance before installing Releases that use the new connections.

  Use `Scrape.fetch` for static pages, `Scrape.render` for finished browser output and `Scrape.extract(url, schema)` for records. Each operation needs only its own provider Layer. Keep `Browser.open` or `Browser.openIn` for live pages. `firecrawlExtraction` uses your existing Firecrawl connection alongside `Firecrawl.scrape` and `Firecrawl.map`.

- d47d752: Remove Cloud Build, build history, source downloads and `Scwrap.Releases`. Save any source you need before upgrading. Remove `Scwrap.Releases` and `instance.toolchain` references in the same upgrade, keeping `Scwrap.providers()` to preserve installed Releases. Build Collections with `scwrap build --out bundle.scwrap` and install the package with `scwrap install bundle.scwrap --name <installation>`, or use the GitHub Action. Collection paths coexist with original standalone IDs.

### Patch Changes

- d47d752: MCP `get_run` now includes up to ten failed or slow sandbox steps when trace metadata is available. Existing Runs without step timings remain readable.
- 65b3136: Allow the hosted instance to supply the two captcha resource IDs for its kitchen-sink check without replacing scraper settings. Existing settings take precedence.
- Updated dependencies [d47d752]
- Updated dependencies [d47d752]
  - @scwrap/deploy@0.20.0

## 0.19.0

### Minor Changes

- 708a9b7: Build Collections locally and install or roll back complete packages from disk or GitHub Releases. Select nested folders in the typed client. Cloud Build remains available but is deprecated.

### Patch Changes

- Updated dependencies [708a9b7]
  - @scwrap/deploy@0.19.0

## 0.18.0

### Patch Changes

- Updated dependencies [a37209e]
  - @scwrap/deploy@0.18.0

## 0.17.0

### Minor Changes

- 1604da5: Deploy multiple catalog Releases or `.ts` files in one Worker activation. The CLI checks up to four builds at once and deploys none if a check fails. The instance retries stale generations for both individual builds and batches. Upgrade the instance before using the CLI for batches.
- a4c187d: Drop Scraper ownership. A Scraper ID is now its plain name, the Definition's tag, in one list per instance, and every token sees, runs, reads and updates every Scraper; Runs, deploys and kept sources still record the token that made them. Upgrading the instance renames every `<owner>/<name>` Scraper to its name, keeping its history, sources and Runs, unless two installed Scrapers share a name. Old `<owner>/<name>` IDs keep resolving, on HTTP, MCP, the CLI and in `SCRAPER_SETTINGS`, until an admin runs `scwrap aliases clear`; they are deprecated and go away in 0.18.0.

  Removed: `scwrap share`, `scwrap fork`, `--owner` and `SCWRAP_OWNER`, `scwrap connect --share`, `scwrap disconnect --owner`, the `share_scraper` and `fork_scraper` MCP tools, the `owner` parameter of the deploy tools and of `POST /builds`, and `client.scraper(Definition, { owner })`, which now takes only the Definition. Connections all belong to the instance and every Scraper can use them. `@scwrap/client` calls `/scrapers/<id>`, so upgrade the instance before the client.

### Patch Changes

- 2a94ae6: Retry a Run with its original idempotency key after an interrupted handoff. Recover secret activation and connection changes after a controller restart. Deploying builds now return IDs scoped to the submitter and owner even when they reuse a compilation. Sharing checks use the connection layers constructed when the bundle loads instead of guessing from source text.
- Updated dependencies [1604da5]
- Updated dependencies [a4c187d]
- Updated dependencies [118a3e6]
  - @scwrap/deploy@0.17.0

## 0.16.0

### Minor Changes

- 2ce58c6: Breaking: the instance no longer serves `/deploy-mcp`, deprecated since 0.14.0. Connect to `/mcp` with the same token.
- 98229fb: A user forks a Scraper they may run into their own prefix as a private Scraper, such as `scwrap/flashscore` to `christof/flashscore`, with `scwrap fork`, the `fork_scraper` tool on `/mcp` or a `fork` command to `POST /deployments`. The fork runs the same Release at once on its owner's connections, keeps the original's source to edit and deploy, and records the Scraper and Release it came from as `forkedFrom`.
- 0feb869: Breaking: `SCRAPER_SETTINGS` entries match only the full Scraper ID, such as `scwrap/cbf-bid-publications`. An entry under a bare ID from before the owner-prefix rename no longer reaches its Scraper; rename its key and set the secret again with `scwrap secrets set SCRAPER_SETTINGS`.

### Patch Changes

- 273d6be: The instance's builder Worker routes `/builds` requests with Effect's `HttpRouter` instead of matching paths and methods by hand. Requests and answers stay the same.
- 723e5ea: Forking a Scraper again while you have that fork of the same Release succeeds and changes nothing, so a fork the CLI or an agent retries after `not_served_yet` no longer answers 409.
- e1d4e7d: `remove_scraper` and `rollback_scraper` on `/mcp` work for `<owner>/<name>` IDs without an explicit `deploymentId`: the key they derive no longer contains the `/`, which the instance refused as invalid deployment data.
- 684ddbd: `list_deployments` and `deployment_history` on `/mcp` now publish the shape of their answer as an output schema, the same schemas as `GET /deployments` and `GET /deployments/history`, instead of a bare object. Their answers are unchanged.
- db65b9a: A bare Scraper ID the instance does not know answers 404 `unknown_scraper` with a message saying IDs are `<owner>/<name>`, such as `scwrap/earthquakes`, and naming the one Scraper with that name the caller can see, if there is exactly one. The code and status stay the same; `/mcp` run tools say the same.
- Updated dependencies [5e3bb5d]
- Updated dependencies [2da11de]
- Updated dependencies [dcbe3d3]
- Updated dependencies [9e81150]
- Updated dependencies [98229fb]
- Updated dependencies [2acfa5d]
- Updated dependencies [faf3f2c]
  - @scwrap/deploy@0.16.0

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

- Updated dependencies [f4e3651]
  - @scwrap/deploy@0.15.0

## 0.14.0

### Minor Changes

- 278830d: Builds can be read after the fact. `GET /builds` lists a token's recent builds (the admin token sees every token's), and `GET /builds/<buildId>/log` returns a build's log: each step with its seconds, the bundle's size, the bundler's warnings, and for a build the build service broke, the step it stopped in and why. The deploy tools of `/mcp` add `list_builds` and `get_build_log`, the CLI adds `scwrap builds` and `scwrap builds log <buildId>`, and `createDeployer` adds `listBuilds` and `readBuildLog`. `@scwrap/deploy/protocol` exports `BuildSummary`, `BuildList` and `BuildLog`. A build whose step crashes now ends with its cause recorded instead of an opaque "Expected never".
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

- 7b8b3e3: The instance serves one MCP server at `/mcp`. The tools a client sees follow its token's roles: the run tools for run access, the deploy and connection tools for deploy access, every tool for a token with both. The server's instructions name the tools the token lacks only when it lacks them. Each `default` token holds one role; to run and deploy through one connection, give the agent an access table entry with both roles. `/deploy-mcp` still works as a deprecated alias and is removed in 0.15.0; point MCP clients at `/mcp` with the same token.

### Patch Changes

- 6136bb6: A deploy answers `active` only once the release Worker serves the new Releases, so a Run started right after it runs the new code instead of answering `unknown_scraper` or failing with "replaced before the Run started". The controller checks the release Worker's generation every second until it answers the new one five times in a row; after 30 seconds without that, the deploy or status read answers 503 `not_served_yet`, and reading it again answers `active` once it is served.
- 91de6aa: Parallel builds queue instead of failing. Every build used to typecheck in one shared build Container, where ten at once ran out of memory and a timed-out check destroyed the Container with every other build in it; builds now spread over four Containers that each run one build at a time. A build the service cannot finish answers `unavailable` with its real reason, such as the Container's crash, in place of `Expected never`, and says it is the build service's failure and to submit the same files again.
- f4a9017: A failed Run's `error` is the error's tag and reason on one line, such as `CityNotFound: Open-Meteo knows no place named "Zzz"`, without the stack trace that followed it; the stack stays on the Run's trace. The MCP authoring guide says to route a site that refuses Cloudflare's network, with 403, 419, 429 or a challenge page, through Apify Proxy.
- 5b5f34b: The MCP authoring guide and tool descriptions answer what agents guessed at in a playtest: where `Firecrawl` comes from, `Layer.empty` for a Scraper without services, how to construct and map errors, how to send headers such as a User-Agent, the strict typecheck settings, that an `unavailable` build error is a build-service failure to retry, and that `deployment_history` lists only replaced Releases. `get_run_items` and `list_runs` accept `cursor: null` for the first page.
- Updated dependencies [278830d]
- Updated dependencies [b86284e]
- Updated dependencies [471fdf8]
- Updated dependencies [12b0665]
- Updated dependencies [6d8c239]
  - @scwrap/deploy@0.14.0

## 0.13.0

### Minor Changes

- 8a22b1d: Add `@scwrap/instance`: declare a Scwrap instance in your own Alchemy Stack next to your Scrapers, and deploy both with `alchemy deploy`. `Instance` creates everything the instance needs from one Cloudflare token, generates the run and deployer tokens unless you pass your own, and serves on workers.dev unless you give it a `domain`. `Releases` deploys every Release module in a directory through the instance's builds and removes the ones you delete.

### Patch Changes

- Updated dependencies [bd84d89]
  - @scwrap/deploy@0.13.0
