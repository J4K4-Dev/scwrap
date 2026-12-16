# @scwrap/domain

## 0.21.0

No changes in this release.

## 0.20.0

### Minor Changes

- d47d752: Connect Surfsky, ScraperAPI and Oxylabs once per instance. Use Oxylabs Residential with ProxiedHttpClient, open interactive Surfsky and Oxylabs browsers, or request managed pages, ranked search results and schema-checked records. For static HTML with an Oxylabs Web Scraper API (Classic) user, choose `oxylabs-scraper` instead of the bearer-key `oxylabs-web`. Upgrade the instance before installing Releases that use the new connections.

  Use `Scrape.fetch` for static pages, `Scrape.render` for finished browser output and `Scrape.extract(url, schema)` for records. Each operation needs only its own provider Layer. Keep `Browser.open` or `Browser.openIn` for live pages. `firecrawlExtraction` uses your existing Firecrawl connection alongside `Firecrawl.scrape` and `Firecrawl.map`.

## 0.19.0

### Minor Changes

- 708a9b7: Build Collections locally and install or roll back complete packages from disk or GitHub Releases. Select nested folders in the typed client. Cloud Build remains available but is deprecated.

## 0.18.0

### Minor Changes

- 953094a: Fall back between providers of one Capability. `Browser.firstAvailable(browserUse(), browserRun())` opens each page with the first provider that covers its location and opens it, and `ProxiedHttpClient.firstAvailable(...)` sends a route's requests through the next provider when one cannot carry them. Only a failed open or a transport failure falls back, never a site's answer, and each fallback logs a warning in the Run's trace.

  `Browser.layer`, `ProxiedHttpClient.layer` and `playwrightBrowser` take a `countries` list that repeats the countries in their type, required for a provider of some countries (and `"all"` for a Browser of every country), so a fallback never opens a page or routes a request through a provider that ignores its country. They also take an optional `provider` name for traces.

## 0.17.0

### Minor Changes

- a4c187d: Drop Scraper ownership. A Scraper ID is now its plain name, the Definition's tag, in one list per instance, and every token sees, runs, reads and updates every Scraper; Runs, deploys and kept sources still record the token that made them. Upgrading the instance renames every `<owner>/<name>` Scraper to its name, keeping its history, sources and Runs, unless two installed Scrapers share a name. Old `<owner>/<name>` IDs keep resolving, on HTTP, MCP, the CLI and in `SCRAPER_SETTINGS`, until an admin runs `scwrap aliases clear`; they are deprecated and go away in 0.18.0.

  Removed: `scwrap share`, `scwrap fork`, `--owner` and `SCWRAP_OWNER`, `scwrap connect --share`, `scwrap disconnect --owner`, the `share_scraper` and `fork_scraper` MCP tools, the `owner` parameter of the deploy tools and of `POST /builds`, and `client.scraper(Definition, { owner })`, which now takes only the Definition. Connections all belong to the instance and every Scraper can use them. `@scwrap/client` calls `/scrapers/<id>`, so upgrade the instance before the client.

## 0.16.0

No changes in this release.

## 0.15.0

No changes in this release.

## 0.14.0

No changes in this release.

## 0.13.0

No changes in this release.

## 0.12.0

### Minor Changes

- 0626da5: Replace grants with connections: each provider's key is a connection on the instance, owned by the deploying token and optionally shared, and the front desk resolves the deployer's own connection, then the shared one, by name on every call.

  - `@scwrap/domain`: `Connection` services, one per provider, replace the `InstanceCredentials` Reference, which stays only for Releases built before. `Connection.local` provides them from the environment in scripts and tests. `Connections` is augmented by `scwrap-connections.d.ts`, so a connection name the token cannot reach is a type error.
  - Provider Layers require their connection and take its name: `browserRun({ connection })`, `browserUse({ connection, timeoutMinutes })` (replacing `browserUseWith`), `apifyProxy({ connection })`, `AiGateway.layerConfig({ gatewayId, connection })` and `firecrawl({ connection })`. `AiGateway.layerConfig` reads its account from the connection, not `CLOUDFLARE_ACCOUNT_ID`.
  - `@scwrap/deploy`: `Deployment.worker` leaves only connections unprovided. `scwrap connect <provider> [--name] [--share] [--set k=v]`, `scwrap connections [pull]` and `scwrap disconnect`; the deployer MCP adds `list_connections`. `scwrap secrets set` takes only `SCRAPER_SETTINGS`.
  - `@scwrap/client`: `GET /scrapers/<id>` no longer returns `grants`.

  Upgrading an instance: add the shared `default` connections (`scwrap connect <provider> --share`) before redeploying any Release, because the build typechecks against them. Releases already installed keep working on the old keys until then.

- 64fa149: Add `@scwrap/firecrawl`: the `Firecrawl` service with `scrape` and `map`, provided by `firecrawl({ connection? })` through a `firecrawl` connection: Firecrawl Cloud, or a self-hosted server when the connection has a `url`.

## 0.11.0

No changes in this release.

## 0.10.0

No changes in this release.

## 0.9.0

### Patch Changes

- 282c31e: Point the docs links at https://scwrap.dev: every package's npm `homepage`, the package READMEs, and the `scwrap` CLI messages that name a docs page.

## 0.8.0

### Minor Changes

- 39ce9f6: The SDKs and the instance now share `effect` 4.2.0 instead of 4.0.5: move your `effect`, `@effect/*` and `@effect/platform-node-shared` override to 4.2.0, `@effect/tsgo` to 0.74.1 and the `playwright-core` override to 1.65.2. `scwrap-sdk.mjs` now also shares `Digest` and `SecureRandom` from `effect/crypto`, which replaced Effect's `Crypto` module in 4.1; it still exports `Crypto` for Releases built against Effect 4.0, deprecated and removed in a later version. `TextCaptchaSolver.fromDecisionModel` sends the captcha as a `Decision.Image` input field, as `effect/ai` 4.1 requires.

## 0.7.0

No changes in this release.

## 0.6.0

### Minor Changes

- 62fe26f: `page.goto` and `navigate` take an optional `NavigationOptions` whose `waitUntil` takes Playwright's values (`load`, `domcontentloaded`, `networkidle`, `commit`). `{ waitUntil: "domcontentloaded" }` returns once the document is parsed instead of waiting for the `load` event, for a site whose ads and trackers delay `load` past the page's `timeout`; the Scraper must then wait for its content with `page.waitFor`. The default still waits for `load`.
