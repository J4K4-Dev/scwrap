# Agent instructions

Scwrap ("scraper wrapper") is one way to write scrapers with Effect: each Scraper is a Definition plus Implementations, deployed as Releases into a private Cloudflare instance and called over HTTPS or MCP. `GLOSSARY.md` holds the domain language; name code and tests with its terms.

The docs are `docs/`, rendered by `apps/docs`. Read the page for the area you change before you change it:

- `docs/README.md` is the introduction, and `docs/getting-started/` builds one Scraper step by step: Definition, HTTP Implementation, tests, Worker release, calling it, then a proxy and a browser.
- Each SDK has a section: `docs/domain/`, `docs/browser/`, `docs/deploy/`, `docs/client/`.
- `docs/instance/` covers the instance: HTTP API, MCP, Runner, deployment service, infrastructure and credentials, and `known-gaps.md`, the one home for caveats.
- `docs/providers/` covers the Capability providers, `docs/catalog/scrapers.md` the example Scrapers, and `docs/project/` the vision, shipping rules and the database Stack.

Docs describe the current state. Do not write history, migration narratives or "previously" text into docs pages or READMEs; git keeps the history. A docs page starts with YAML `title` and `description` and has no H1; the site renders both as the heading. A new page also needs a sidebar entry in `apps/docs/.vitepress/config.ts`. Copy code samples from source that compiles; never write an API that is not in the code.

The setup is a Scwrap instance: a release Worker that runs every Release in its own Dynamic Worker sandbox, a controller Worker that deploys it, the proxy relay Container and R2 in one Cloudflare account. Scrapers are written with `@scwrap/domain`, declared as Releases with `@scwrap/deploy`, deployed with the `scwrap` CLI, and called with `@scwrap/client` or the instance MCP. `ScwrapInstance/production` runs at `scwrap.j4k4.dev`, and every push to `main` deploys it after the tests pass. This repository holds the instance, the SDKs and two example Scrapers; real Scrapers live in their own repositories and are deployed to an instance with the CLI and the SDKs, which they install from npm (a `v*` tag on `main` publishes them; `docs/project/shipping-safely.md`). The production instance also runs Scrapers deployed from another repository: never remove a Release from it that this repository's catalog does not hold.

We build the way [rat-stack](https://ratstack.sh) does: Effect for the hard parts, Alchemy for the infrastructure, and a fence that makes the easy path the right one. Its [AGENTS.md](https://ratstack.sh/AGENTS.md), [VISION.md](https://ratstack.sh/VISION.md), lore, and skills are the reference. Run `pnpm vendor:agent-sources` to get a local copy under `.agent_sources/`. This file is the law for this repo; where it and rat-stack disagree, this file wins.

## Stack contract

Keep dependencies exact. Pins follow rat-stack's `pins.md` except Effect, `@effect/tsgo` and Alchemy, which are ahead of it (see below).

- pnpm `11.3.0` workspaces + Turborepo (`apps/*`, `packages/*`); Node `>=24.18.0`. Do not install with npm or Bun.
- Effect `4.2.0` (stable) with `@effect/vitest` and `@effect/platform-node` `4.2.0`, and `@effect/tsgo` `0.74.1`. 4.0 promoted the `effect/unstable/*` modules: import `effect/http/*`, `effect/process`, `effect/ai` and `Arbitrary` from `effect`, never `effect/unstable/*`. Since 4.1 randomness and hashing live in `effect/crypto` (`SecureRandom`, `Digest`), and a `DecisionModel` takes images as `Decision.Image` input fields.
- `@effect/ui` at the pkg.pr.new snapshot `9a74c82`, only in `@scwrap/ui`; it has no npm release yet.
- Alchemy `2.0.0-beta.88` for every cloud resource, declared from `apps/infra/alchemy.instance.ts` (the instance) and `alchemy.database.ts` (the database Stack). Its providers are separate packages at the same version: `@alchemy.run/cloudflare`, `@alchemy.run/planetscale` and `@alchemy.run/axiom`. beta.79, rat-stack's pin, imports `effect/unstable/*` and fails to load on Effect 4.
- TypeScript `7.0.2` strict, patched by `@effect/tsgo` in `prepare`, so the Effect language service diagnostics in `tsconfig.base.json` fail `tsc`.
- `@effect/vitest` for every Effect test: `it.effect`, `it.effect.prop`, `it.layer`. Running Effects by hand in tests is a lint error.
- Oxlint with `@scwrap/oxlint-rules`: every Oxlint category minus the rules it turns off, the vendored anti-slop rules, and our own plugins; Oxfmt for formatting.
- varlock: declare every environment variable in `.env.schema`, run `pnpm env:check` after editing it.

## Packages

**SDKs and the instance**

| Package | Path | Job |
| --- | --- | --- |
| `@scwrap/domain` | `packages/domain` | The domain SDK: `Scraper.make`/`Scraper.layer`/`Scraper.run`/`Scraper.rpc`, Shared errors, `BrowserError`, the `navigate` and `clickUntilChanged` page helpers, `Download` and the other HTTP helpers, and the `ProxiedHttpClient`, `Browser` and `TextCaptchaSolver` ports (a location is a type parameter, so a provider that does not cover it fails to type-check) with the `firstConfident` combinator and `TextCaptchaSolver.fromDecisionModel` over `effect/ai`'s `DecisionModel`. `/testing` holds the test kit, `FakeSite` and `ScraperTest.run`. Platform-neutral; depends only on `effect`. |
| `@scwrap/browser` | `packages/browser` | The Browser providers: `browserRun` (`/browser-run`, Cloudflare Browser Run through the release Worker's `BROWSER` binding, covers no location), `browserUse` (`/browser-use`, Browser Use over CDP, covers every country), `nodeBrowser` (`/node`, a local Chromium for tests and scripts) and `playwrightBrowser`, a provider over any Playwright connection. The `Browser` port itself is in `@scwrap/domain`. |
| `@scwrap/deploy` | `packages/deploy` | The deployment SDK: `Deployment.worker` release descriptors; `/client` the bundler and `createDeployer` upload client; `/protocol` the deployment wire schemas; `/shared` the one shared Effect module of Worker releases; and the `scwrap` CLI (`deployments`, `deploy`, `retry`, `remove`) on `effect/cli`. |
| `@scwrap/client` | `packages/client` | Typed instance client: `createClient`, `client.scraper(Definition).start/run/stream/result/items/runs` decoding against the Definition; `/protocol` the result and catalog schemas the Worker and MCP share. |
| `@scwrap/platform-cloudflare` | `packages/platform-cloudflare` | The instance runtime: the release Worker's catalog, run and result routes, the `Runner` Durable Object class of Run owners and idempotency keepers, one Dynamic Worker sandbox per Release, the front desk with the proxy relay Container, the caller MCP at `/mcp`, `/platform-build` (both Workers' bundles), and `/deployments`, the serialized deployment controller that runs in the controller Worker, with `installInstance`. |
| `@scwrap/infra` | `apps/infra` | The Alchemy Stacks: `alchemy.docs.ts` (`ScwrapDocs`: the docs site on `scwrap.dev`); `alchemy.instance.ts` (`ScwrapInstance`: controller Worker, release Worker, proxy relay Container, the artifacts and Run results buckets) with `src/instance-scrapers.ts`, the instance's release catalog; and `alchemy.database.ts` (`ScwrapDatabase`: a retained PlanetScale Postgres and its Hyperdrive connection, which no code in this repository reads; see `docs/project/database-stack.md`). |
| `@scwrap/docs` | `apps/docs` | VitePress site rendering every page in `docs/`, served at `https://scwrap.dev` by the `scwrap-docs` static-assets Worker of the `ScwrapDocs` Stack (`apps/infra/alchemy.docs.ts`), which every push to `main` deploys. Instances serve no docs; production's release Worker answers every `GET` outside the API with a 301 to the same path on `scwrap.dev` (`SCWRAP_INSTANCE_REDIRECT_ORIGIN`). Preview it through the `docs` portal (`amp orb services ensure`) or `pnpm --filter @scwrap/docs dev` on port 4100. Its build fails on a dead link. |
| `@scwrap/ui` | `packages/ui` | The instance dashboard, private: `route(prefix)`, an `effect/http` route serving a static [Effect UI](https://ui.effect.website) page that calls the HTTP API with the run token, and `/worker`, the dashboard Worker the `ScwrapInstance` Stack deploys when `SCWRAP_INSTANCE_DASHBOARD=on` (`docs/instance/dashboard.md`). |
| `@scwrap/oxlint-rules` | `packages/oxlint-rules` | The lint config `oxlint.config.ts` extends: all six Oxlint categories with the rules we turn off and the option settings, the `anti-slop` and `anti-slop-effect` plugins vendored under `src/anti-slop/`, and our `no-comments`, `effect-tests` and `scwrap-boundaries` plugins. Oxlint loads it as TypeScript source, so it has no build. |

**Capability providers**

| Package | Path | Job |
| --- | --- | --- |
| `@scwrap/platform-apify` | `packages/platform-apify` | Apify Proxy as the proxy provider: `apifyProxy`, a `ProxiedHttpClient` over `cloudflare:sockets` with HTTP CONNECT for Worker releases, and the same from `/node` for Node. |
| `@scwrap/captcha-templates` | `packages/captcha-templates` | Local `TextCaptchaSolver`: a template-matching engine for fixed-font text captchas plus a trainer for site-owned glyph models, and `upscaleCaptcha`, the JPEG-to-PNG upscaling a hosted decision model reads better. |
| `@scwrap/ai-cloudflare` | `packages/ai-cloudflare` | Workers AI wiring for AI Capabilities: `AiGateway`, the `@effect/ai-cloudflare` `CloudflareClient` through AI Gateway with retries, for Clef as `CloudflareDecisionModel`. |

**Example Scrapers**

| Package | Path | Job |
| --- | --- | --- |
| `@scwrap/earthquakes` | `packages/earthquakes` | USGS earthquake feed (`Earthquakes`, `UsgsFeedLive`, Definition alone at `/schema`): the template Scraper. Its `earthquakes` Worker release lives in `apps/infra`. |
| `@scwrap/kitchen-sink` | `packages/kitchen-sink` | One check per Capability (`KitchenSink`, `KitchenSinkLive`), each reported as an item: settings, direct HTTP, `apifyProxy`, captcha templates, Clef through `AiGateway`, `browserRun`, and `browserUse` only on request. Its `kitchen-sink` Worker release in `apps/infra` runs after every production deploy. |

Deployed identifiers are Scwrap's: the `ScwrapInstance`, `ScwrapDocs` and `ScwrapDatabase` Stacks, `scwrap-instance-<stage>` Workers (production: `scwrap.j4k4.dev`), the `scwrap-docs` Worker (`scwrap.dev`), the `J4K4-Dev/scwrap` repository, and the `scwrap-*` OpenBao roles. Renaming a Stack changes its state identity and recreates everything in it; renaming a physical name usually replaces that resource. Both are deploys and need sign-off. The domain lives in Jakob's Cloudflare account.

Each Scraper owns one package and defines its own input, output and error schemas. Keep source-specific parsing and tests with that Scraper; do not group Scrapers by subject or extract a shared schema package. Add a Scraper here only as an example of a pattern the framework supports.

Add a package when it has its first real job, and only if it passes rat-stack's cartridge test: one package plus one `Layer.provide` or Stack line to add it; deleting both removes it and `pnpm verify` still passes. New execution belongs in the instance runtime in `@scwrap/platform-cloudflare`; the direction is Cloudflare only.

## Commands

| Command | Purpose |
| --- | --- |
| `pnpm install` | Install dependencies; `prepare` patches TypeScript and installs git hooks |
| `pnpm check` | varlock, typecheck, lint, format check, and `pnpm slop`; one task at a time in an orb |
| `pnpm slop` | knip (unused files, exports, dependencies), jscpd (duplication under `.jscpd.json`'s threshold), sherif (workspace `package.json` hygiene) |
| `pnpm test` | Run every Vitest suite; one package at a time in an orb |
| `pnpm fix` | Apply Oxfmt and safe Oxlint fixes; run it only when you mean to rewrite files |
| `CI=1 pnpm infra:database:plan --stage dev --no-input` / `… infra:database:deploy` | The `ScwrapDatabase` Stack, from an orb only. The plan guard refuses replacing, deleting or detaching the PlanetScale database; deploying needs approval (`docs/project/database-stack.md`) |
| `pnpm scwrap deployments` / `deploy` / `retry` / `remove` | The deployment CLI for an instance: show installed releases, build and deploy releases from a catalog through a journal (`pnpm scwrap deploy <scraper-id>`; the catalog defaults to `apps/infra/src/instance-scrapers.ts`), reconcile a pending journal, remove an installed release (`docs/deploy/cli.md`). Deploying to an instance needs approval |
| `pnpm infra:instance:setup --stage <stage>` / `… instance:destroy` | Write a new instance's `.env.<stage>` (asks for the URL and two Cloudflare tokens, derives the account and zone, generates the run and deployer tokens), and delete a stage completely (`docs/instance/infrastructure.md`). Destroying needs approval |
| `CI=1 pnpm infra:instance:plan --stage production --no-input` / `… instance:deploy` | The `ScwrapInstance` Stack with the instance's own OpenBao document, `scwrap/<stage>/instance` (`docs/instance/infrastructure.md`). Deploying needs approval |
| `CI=1 pnpm infra:docs:plan --stage production --no-input` / `… docs:deploy` | The `ScwrapDocs` Stack, the docs site on `scwrap.dev`, with the production instance's Cloudflare credentials (`docs/instance/infrastructure.md#the-docs-site`). CI deploys it on every push to `main` |
| `pnpm changeset` / `changeset version` | Add a changeset for an SDK change; release the SDKs by consuming the pending changesets, then push `main` with the `v<version>` tag (`docs/project/shipping-safely.md#releasing`) |
| `pnpm vendor:agent-sources` | Shallow-clone Effect, effect-solutions, Alchemy, and rat-stack at the pinned versions |
| `pnpm verify` | The full gate, `turbo run check test build`, required before calling a change ready. With `AMP_ORB` set it adds `--concurrency=1`, so the heaviest step (tsgolint, about 1.5 GB) runs alone and the gate fits an a1.small orb (4 GB); never run the parallel `pnpm turbo run check test build` in an orb |

## Fence

The fence wins over prose. If a hook or check fails, fix the cause.

- Every commit that changes a published SDK's `src/`, `bin/` or `README.md` carries a changeset (`pnpm changeset`; `patch` only within the domain contract, else `minor`). Lefthook pre-push and CI run `changeset status` and fail without one. You decide when to release the SDKs: batch pending changesets into one `pnpm changeset version` commit and push it with its `v<version>` tag, which publishes all seven to npm and cannot be undone.
- Lefthook pre-commit runs `pnpm check` and `pnpm test`. In an orb (`AMP_ORB` set), `prepare` installs it with `--force` into the global `core.hooksPath`, next to Amp's own hooks.
- No pull requests: verify in an Amp orb with `pnpm verify`, then push straight to `main` when authorized. GitHub Actions (`.github/workflows/ci.yml`) has two job groups on every push: **Lint, typecheck, and build** (`pnpm turbo run check build`, `pnpm scwrap --help`, and the `@scwrap/deploy` and `@scwrap/infra` tests including the PlanetScale plan guard; it archives the build outputs) and two parallel **Test** jobs (Captcha, Other packages) that run alongside it, each building its own prerequisites; the deploy reuses the archive. **Deploy production** waits for the build and every test job, reads `scwrap/production/instance` through the GitHub OIDC role `scwrap-ci` (environment `production`), deploys the `ScwrapDocs/production` Stack (the docs on `scwrap.dev`) and the `ScwrapInstance/production` Stack, then `pnpm scwrap deploy --changed` for the catalog, keeping the journal as a workflow artifact, and runs `kitchen-sink`, failing when a Capability check fails. Authorization to push includes that deployment. Fix a red `main` before anything else.
- Never pass `--no-verify` to git. `scripts/vcs-command-policy.js` is the policy; `.amp/plugins/block-git-no-verify.ts`, `.claude/settings.json`, and `.cursor/hooks.json` enforce it per harness.
- No comments in code (`no-comments/no-comments`). Put meaning in names, types, tests, commit messages, or `docs/`. Tool directives, `@deprecated` JSDoc tags included, survive with a reason after `--`; every type assertion carries a one-line `SAFETY:` comment.
- `knip.json` ignores and the `.jscpd.json` threshold only shrink. An export without a caller is deleted, not ignored.
- Overrides are targeted and explained: `// oxlint-disable-next-line <rule> -- <reason>` and `// @effect-diagnostics-next-line <rule>:off -- <reason>`. Lint exemptions only shrink.
- In an orb, oxlint's JS plugins need `vm.overcommit_memory=1`; `.agents/resume` sets it. Without it oxlint aborts with an allocator panic.

## Source-first Effect and Alchemy work

Before writing or reviewing Effect code, read the installed `node_modules/effect/AGENTS.md` (for example `packages/domain/node_modules/effect/AGENTS.md`); it matches the pinned version. Then read pinned sources from `.agent_sources/` rather than memory: the Effect 4 API differs from Effect 3 (`Schema.TaggedError`, not `Data.TaggedError`; `Schema.optionalKey`/`withDecodingDefault`, not `optionalWith`). For Alchemy, read `node_modules/@alchemy.run/cloudflare/src/` and rat-stack's `skills/learn-alchemy`.

## Project law

- Native Effect first. Use `effect/rpc`, `effect/persistence` (`KeyValueStore`, `PersistedQueue`, `PersistedCache`, `RateLimiter`), `effect/observability`, Workflow, `Schedule` and `Schema.TaggedError` before writing a Scwrap abstraction. Add our own only where Effect has a gap, and say which gap.
- Schemas are the contract. A Scraper's Definition is an `effect/rpc` streaming Rpc with input, output and error schemas; the instance catalog's JSON Schemas, MCP tool schemas and the client's types are derived from it, never hand-written.
- Every item a caller sees has passed the Definition's output schema. RPC encodes against it only across a serialized transport, so whatever runs an Implementation in process must check its output itself; `Scraper.run` does.
- Each Scraper declares its error union: Shared errors the platform reacts to plus its own `Schema.TaggedError`s. An Implementation that can fail with an undeclared error must not compile.
- Failure context lives in traces. Name steps with `Effect.fn`, add context with `Effect.annotateCurrentSpan`, and put a storage key or link on the span for anything large (screenshots, page bodies). No separate evidence service.
- The domain SDK owns contracts and job-shaped ports and stays platform-neutral. Ports may name `effect/http` types such as `HttpClient`; `effect/http-api`, vendor SDKs, and Alchemy stay out of `packages/domain` (`scwrap-boundaries/no-core-adapters`). A Scraper package never imports `@scwrap/deploy`.
- Retries, cancellation and resumable lifecycles use native Effect: `Effect.retry` with `Schedule`, and Workflow when a job must survive restarts.
- Tests earn their place. Test at agreed seams through public interfaces; prefer properties (`it.effect.prop` over Effect `Arbitrary`) and model tests over examples; plant a bug before trusting a new property. No tautological, change-detector, or bug-repro tests without a behaviour gap.
- Test data lives in `test/fixtures/`. HTML pages, images and other files a test loads go in the `fixtures/` folder next to the test, never beside the test code (`scwrap-boundaries/test-data-in-fixtures`).
- Worker initialization runs at deploy time and again at runtime. Guard deploy-only declarations with `globalThis.__ALCHEMY_RUNTIME__ !== true` (rat-stack lore "Worker init runs twice").

## Architecture

- A Scraper is a Definition plus Implementations. An Implementation is a Layer whose requirement type lists its Capabilities. A Release (`Deployment.worker`, the default export of a release module, here `apps/infra/src/instance-*.ts`, listed in a catalog module whose default export is the array of Releases, here `instance-scrapers.ts`) provides every Capability itself: an instance supplies none, so a Release that misses one fails to typecheck at that line. The instance checks every item against the release's Definition before storing it.
- Storage and execution stay out of Scraper packages: the same Scraper runs in a test, a script or an instance. Instances have no triggers of their own; any HTTPS caller with the run token starts a run.
- Provide expensive resources (browsers, proxy sessions) inside the stream with `Stream.provide` or `Effect.scoped`, so acquisition stays lazy and cleanup runs when the stream ends.
- Instances export every Run's spans over OTLP to their own Axiom dataset, `scwrap-traces-<stage>`; the Worker and the Runner share one trace per Run (`docs/instance/tracing.md`). Keep secrets out of span names, attributes and error messages.
- Dependency direction: apps → Scraper and framework packages → `effect`. Scraper packages live in `packages/*` and import framework packages, never apps. Only `apps/infra` imports Stack wiring (`scwrap-boundaries/no-cross-layer-imports`).
- There is no pricing and no fallback between Implementations. A consumer that wants a second source composes Scrapers itself.
- Module-level `let`/`var` in `src/` is banned (`scwrap-boundaries/no-module-level-mutable-state`): a Worker isolate shares it across requests.

## Boundaries and sign-off

- Safe by default: code and tests inside the existing packages, docs, new glossary terms, tightening lint rules, and `CI=1 pnpm infra:instance:plan --stage <stage> --no-input` against the verified target account. An unflagged `alchemy plan` may offer to deploy Alchemy's state store; decline unless approved.
- Needs owner sign-off: adding or changing a dependency or pin; loosening `oxlint.config.ts`, `@scwrap/oxlint-rules`, `tsconfig.base.json` diagnostics, `lefthook.yml`, or the VCS policy; deploying an instance's infrastructure, the database Stack, or a release into an instance (`pnpm scwrap deploy`; `retry` only continues an approved journal); a push to `main`, which deploys production; adding a new package; adding a vendor or its credentials.
- Personal OpenBao is the credential source of truth. Each instance has its own KV v2 document, such as `scwrap/production/instance`; the database Stack reads `scwrap/development/deployment` and `scwrap/development/database`. `apps/infra/src/with-credentials.ts` exchanges the Amp workload identity for a short-lived token and revokes it when the command ends; with no OpenBao address set it takes an instance's credentials from plain environment variables instead. Read `docs/instance/infrastructure.md` before rotating credentials, changing credential access, changing accounts, or planning and deploying: it holds the account, state-store and stage checks. Declare names in `.env.schema`; keep management tokens out of repository files, GitHub secrets, Alchemy profiles, setup snapshots, and deployed Workers. Use `pnpm infra:*` for credential mapping. CI code checks remain credential-free.
