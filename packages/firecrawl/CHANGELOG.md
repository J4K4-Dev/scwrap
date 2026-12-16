# @scwrap/firecrawl

## 0.21.0

### Patch Changes

- b579e2c: Fail with `UpstreamDown` when Firecrawl sends its headers but does not finish the body within 2 minutes. The deadline covered only the headers, so a stalled answer kept the Run waiting until its own time limit.
- @scwrap/domain@0.21.0

## 0.20.0

### Minor Changes

- d47d752: Connect Surfsky, ScraperAPI and Oxylabs once per instance. Use Oxylabs Residential with ProxiedHttpClient, open interactive Surfsky and Oxylabs browsers, or request managed pages, ranked search results and schema-checked records. For static HTML with an Oxylabs Web Scraper API (Classic) user, choose `oxylabs-scraper` instead of the bearer-key `oxylabs-web`. Upgrade the instance before installing Releases that use the new connections.

  Use `Scrape.fetch` for static pages, `Scrape.render` for finished browser output and `Scrape.extract(url, schema)` for records. Each operation needs only its own provider Layer. Keep `Browser.open` or `Browser.openIn` for live pages. `firecrawlExtraction` uses your existing Firecrawl connection alongside `Firecrawl.scrape` and `Firecrawl.map`.

### Patch Changes

- Updated dependencies [d47d752]
  - @scwrap/domain@0.20.0

## 0.19.0

### Patch Changes

- Updated dependencies [708a9b7]
  - @scwrap/domain@0.19.0

## 0.18.0

### Patch Changes

- Updated dependencies [953094a]
  - @scwrap/domain@0.18.0

## 0.17.0

### Patch Changes

- Updated dependencies [a4c187d]
  - @scwrap/domain@0.17.0

## 0.16.0

### Patch Changes

- @scwrap/domain@0.16.0

## 0.15.0

### Patch Changes

- @scwrap/domain@0.15.0

## 0.14.0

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

- 64fa149: Add `@scwrap/firecrawl`: the `Firecrawl` service with `scrape` and `map`, provided by `firecrawl({ connection? })` through a `firecrawl` connection: Firecrawl Cloud, or a self-hosted server when the connection has a `url`.

### Patch Changes

- Updated dependencies [0626da5]
- Updated dependencies [64fa149]
  - @scwrap/domain@0.12.0
