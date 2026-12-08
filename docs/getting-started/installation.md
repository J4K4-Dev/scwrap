---
title: Installation
description: One repository holds your instance and your Scrapers. Start from scwrap-template and deploy both with alchemy deploy.
---

One repository holds your instance and your Scrapers. Its `alchemy.run.ts` declares the instance with [`@scwrap/instance`](https://www.npmjs.com/package/@scwrap/instance) and deploys every Release in `scrapers/` to it, so one `alchemy deploy` brings up both.

To add Scrapers to an instance that already runs, such as one a colleague administers, start from [scwrap-scrapers-template](https://github.com/J4K4-Dev/scwrap-scrapers-template) instead. It needs only the instance's URL and your own token, which an admin creates with `scwrap users add`; your Scrapers deploy under your name and stay private until you share them. Its GitHub Actions workflow runs `scwrap check` on every push and [`scwrap deploy`](../deploy/cli.md#scwrap-deploy) on `main`.

## Requirements

| You need | |
| --- | --- |
| Node.js | `>=24.18.0` |
| pnpm | `11.3.0`. Do not install with npm or Bun: the workspace relies on pnpm's settings and exact pins. |
| A Cloudflare account | On the Workers Paid plan ($5 a month) with R2 enabled. Give the instance an account of its own ([A dedicated account](../instance/infrastructure.md#a-dedicated-account)). |

## Start from the template

```sh
git clone https://github.com/J4K4-Dev/scwrap-template.git my-scrapers
cd my-scrapers && pnpm install
```

```text
my-scrapers/
  package.json      @scwrap/instance, the SDKs, alchemy
  alchemy.run.ts    the instance and its Releases
  scrapers/
    hn-top.ts       one file per Scraper: Definition, Implementation and Release
```

**Example** (`alchemy.run.ts`)

```ts
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Scwrap from "@scwrap/instance";
import * as Alchemy from "alchemy";
import { Effect, Layer } from "effect";

export default Alchemy.Stack(
  "Scrapers",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Scwrap.providers()),
    state: Cloudflare.state(),
  },
  Effect.gen(function* scrapers() {
    const scwrap = yield* Scwrap.Instance("Scwrap");

    yield* Scwrap.Releases("Scrapers", {
      from: new URL("./scrapers/", import.meta.url),
      instance: scwrap,
    });

    return { url: scwrap.url };
  })
);
```

`Releases` sends every `.ts` file in `scrapers/` whose default export is a Release ([One-file Scrapers](../deploy/one-file.md)) to the instance's [builds](../instance/deployment-service.md#builds), which typecheck and deploy it. Only files that changed are sent again, and a file you delete is removed from the instance.

## Deploy

[Create the Cloudflare token](https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=%5B%7B%22key%22%3A%22c1fde68c7bcc44588cbb6ddbc16d6480%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%225e33b7d77788455c9fdf18cbd38ee5a0%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22adc8fa2bc6124928a8b3314dc63a1235%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22bdbcd690c763475a985e8641dddc09f7%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22bf7481a1826f439697cb59a20b22293e%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22e086da7e2179491d91ee5f35b3ca210a%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%226c8a3737f07f46369c1ea1f22138daaf%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22c8fed203ed3043cba015a93ad1616f1f%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%225bc3f8b21c554832afc660159ab75fa4%22%2C%22type%22%3A%22edit%22%7D%5D&name=scwrap) in the Cloudflare dashboard: choose the account and keep every permission the link selects. The Stack uses its *Account API Tokens Write* to create the narrower token the instance installs Releases with; Cloudflare grants that permission only to tokens created in its dashboard. Then deploy, with a stage name of your choice:

```sh
export CLOUDFLARE_ACCOUNT_ID=<account id> CLOUDFLARE_API_TOKEN=<token>
pnpm deploy --stage acme
```

The first deploy takes about three minutes and prints the instance's URL, `https://scwrap-instance-acme-controller.<your subdomain>.workers.dev`. The admin token is generated once and kept in the Stack's state. It acts as the user `admin`. The Releases the Stack declares are the instance's own, so they go under `scwrap/`. Read it and run the example; add people as [users](../instance/infrastructure.md#users) and give callers their own tokens instead of this one:

```sh
URL=https://scwrap-instance-acme-controller.<your subdomain>.workers.dev
TOKEN=$(pnpm -s alchemy state read Scrapers/acme/ScwrapTokens --reveal | sed -n '/^{/,$p' | jq -r .attr.adminToken.__redacted__)
curl -sS -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"limit":3}' "$URL/scrapers/scwrap/hn-top/run"
```

Read the Run with `GET /results/<resultId>/items` ([HTTP API](../instance/http-api.md)), or connect an MCP client to `/mcp` ([MCP](../instance/mcp.md)). Provider keys are runtime data, not infrastructure: store them with [`scwrap connect`](../deploy/cli.md) and the same token.

## Options

`Instance` takes these props; all are optional.

| Prop | Default | Is |
| --- | --- | --- |
| `domain` | none | A hostname in a zone of the account, such as `scwrap.example.com`, instead of the workers.dev URL. The token's Zone Read finds the zone. |
| `dashboard` | `false` | Serve the [dashboard](../instance/dashboard.md) at `/dashboard/`. |
| `retentionDays` | `30` | Days Run records and items are kept, 1 to 3650. |
| `browserOrigins` | none | HTTPS origins whose browser pages may read `/scrapers` and `/results` ([Browsers](../instance/http-api.md#browsers)). |
| `redirectOrigin` | none | An HTTPS origin every `GET` outside the API redirects to. |
| `sharedAccount` | `false` | Run in an account that holds other Workers or secrets ([A dedicated account](../instance/infrastructure.md#a-dedicated-account)). |
| `adminToken` | generated | The instance's admin token, when another tool such as Terraform or Vault owns them. Unset, they are generated once and kept in the Stack's state. |
| `deployToken` | created | A token with Workers Scripts Write and Secrets Store Write on the account, for a `CLOUDFLARE_API_TOKEN` that cannot create tokens. |

A stage holds one instance: its Workers are named `scwrap-instance-<stage>`.

## Upgrading and removing

`@scwrap/instance` pins the platform, the toolchain the instance builds with and the SDK version it accepts. Upgrade every `@scwrap/*` package to the same version, then deploy: the instance is upgraded first, then every Release is built again against the new SDKs.

```sh
pnpm up @scwrap/instance@<version> @scwrap/deploy@<version> @scwrap/domain@<version>
pnpm deploy --stage acme
```

`pnpm destroy --stage acme` deletes the instance with every Release, Run and item in it, and the token the Stack created.

## Get the SDKs

The SDKs are published on npm under the `@scwrap` scope, each with a provenance statement that ties it to the Scwrap repository's Publish SDKs workflow.

| Package | Job |
| --- | --- |
| `@scwrap/domain` | Definitions, `Scraper.layer`, `Scraper.run`, Shared errors, HTTP helpers, the Capability ports, and the test kit at `@scwrap/domain/testing`. |
| `@scwrap/browser` | The `Browser` providers: Cloudflare Browser Run, Browser Use and a local Chromium. |
| `@scwrap/deploy` | `Deployment.worker` and the `scwrap` CLI. |
| `@scwrap/client` | The typed instance client. |
| `@scwrap/platform-apify` | Apify Proxy, for Workers and for Node. |
| `@scwrap/captcha-templates` | The local template captcha solver. |
| `@scwrap/ai-cloudflare` | Workers AI through AI Gateway. |
| `@scwrap/firecrawl` | Firecrawl Cloud and self-hosted Firecrawl. |
| `@scwrap/instance` | The instance as Alchemy resources: `Instance`, `Releases` and their `providers()`. |

All are MIT-licensed. Depend on each with an exact version, the one your instance runs; `pnpm view @scwrap/domain version` shows the newest on npm. The examples in this guide use `0.5.0`.

> [!IMPORTANT]
> The SDKs and the instance share exactly one `effect`, `4.2.0`. Every artifact records the SDK version and the Effect version it was built with; the instance accepts only its own Effect version, and its own SDK version or the one before it ([How Releases are built](../deploy/how-releases-are-built.md#versions-an-instance-accepts)). When an upgrade of your instance changes either, move your SDK dependencies to the versions it runs.

## A package per Scraper

A Scraper that grows tests and helpers gets a package of its own, and the repository becomes a pnpm workspace. The rest of Getting Started builds the `quotes` Scraper this way. Its Release module goes in `scrapers/`, where `Releases` finds it.

### The workspace file

The workspace file lists the packages and pins two dependencies the SDKs do not pin for you.

**Example** (`pnpm-workspace.yaml`)

```yaml
packages:
  - "packages/*"
  - "releases"

allowBuilds:
  esbuild: true

overrides:
  "@effect/platform-node-shared": "4.2.0"
  "playwright-core": "1.65.2"

minimumReleaseAgeExclude:
  - "@scwrap/*"
```

Why the less obvious lines are there:

| Setting | Reason |
| --- | --- |
| `allowBuilds: esbuild` | The `scwrap` CLI bundles Releases with esbuild, which installs its binary in a build script. |
| `minimumReleaseAgeExclude` | pnpm installs a version only once it is a day old. Excluding the `@scwrap` scope lets you move to an SDK release on the day it is published, whatever its version. |
| `@effect/platform-node-shared`, `playwright-core` | `@effect/platform-node` asks for `@effect/platform-node-shared` `^4.2.0`, which would otherwise resolve to a version newer than the instance's `effect`. `@cloudflare/playwright` accepts any `playwright-core`; the override keeps the `1.65.2` that `@scwrap/browser` pins. |

### The root package.json

The root package holds the tools every package shares and the `scwrap` script.

**Example** (the relevant parts of `package.json`)

```json
{
  "private": true,
  "type": "module",
  "scripts": {
    "prepare": "effect-tsgo patch",
    "scwrap": "SCWRAP_CATALOG=\"${SCWRAP_CATALOG:-releases/src/catalog.ts}\" scwrap"
  },
  "devDependencies": {
    "@effect/tsgo": "0.74.1",
    "@scwrap/deploy": "0.5.0",
    "effect": "4.2.0",
    "typescript": "7.0.2"
  }
}
```

- `prepare` patches TypeScript with the Effect language service, so Effect mistakes such as a missing Capability fail `tsc`.
- `pnpm scwrap` runs the [`scwrap` CLI](../deploy/cli.md) with your catalog as the default.
- `effect` is exactly `4.2.0`. In the SDK packages `effect` is an exact peer dependency, and `scwrap deploy` refuses to build against any other version:

```text
Releases build against effect 4.2.1, but the instance shares effect 4.2.0. Install effect 4.2.0 exactly.
```

Copy [`tsconfig.base.json`](../../tsconfig.base.json) from the Scwrap repository to your repository's root. It turns the Effect language service diagnostics into errors.

Then install:

```sh
pnpm install
```

### The layout

```text
your-scrapers/
  package.json          the tools and the scwrap script
  pnpm-workspace.yaml   the workspace packages and pins
  tsconfig.base.json    copied from the Scwrap repository
  packages/
    quotes/             one package per Scraper
      package.json      exports "." and "./schema"
      tsconfig.json
      tsconfig.build.json
      vitest.config.ts
      src/
        quote.ts        input and output schemas
        definition.ts   the Definition
        api.ts          an Implementation
        index.ts        public exports
      test/
        acceptance.test.ts
  releases/
    package.json        name releases, depends on @scwrap/deploy and every Scraper it releases
    tsconfig.json
    src/
      quotes.ts         one module per Release
      catalog.ts        the array of Releases
```

Each Scraper owns one package. Its package depends on the SDKs by exact version and on `"effect": "4.2.0"`. A Scraper package never imports the deployment SDK, so the same Scraper runs in a test, a script or an instance.

The `releases` package holds one module per Release and the catalog, whose default export is the array of Releases that `scwrap deploy` reads. Release modules are `.ts` files that Node loads with type stripping, so `releases/tsconfig.json` allows `.ts` imports. Copy it from the Scwrap repository's [`apps/infra/tsconfig.json`](../../apps/infra/tsconfig.json):

```json
{
  "extends": "../tsconfig.base.json",
  "compilerOptions": {
    "allowImportingTsExtensions": true,
    "lib": ["ES2023", "DOM"],
    "module": "Preserve",
    "moduleResolution": "Bundler",
    "target": "ESNext"
  },
  "include": ["src/**/*.ts"]
}
```

### Commands you will use

| Command | Purpose |
| --- | --- |
| `pnpm --filter <package> test` | Run one package's tests. |
| `pnpm --filter <package> build` | Build one package into `dist/`. |
| `pnpm --filter '{./releases}^...' build` | Build every Scraper package the Releases import. |
| `pnpm scwrap` | The deployment CLI for your instance. |

Tests use fake HTTP clients and a local Chromium. They need no cloud credentials.

## Next

[Your first Scraper](your-first-scraper.md) creates the `quotes` package.
