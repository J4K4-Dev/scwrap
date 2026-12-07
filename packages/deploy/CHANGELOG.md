# @scwrap/deploy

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
