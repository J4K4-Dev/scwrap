---
title: Installation
description: Your Scrapers live in a repository of your own. Build the SDK tarballs from the Scwrap repository, vendor them, and set up the workspace.
---

Two repositories work together:

| Repository | Holds | You use it to |
| --- | --- | --- |
| The Scwrap repository | The instance's Stack, the SDKs, the `scwrap` CLI and one example Scraper | Install and upgrade your instance ([Setting up a new instance](../instance/infrastructure.md#setting-up-a-new-instance)) and build the SDK tarballs. |
| Your Scraper repository | Your Scraper packages and their Releases | Write, test and deploy your Scrapers to the instance. |

This guide sets up the second one. The rest of Getting Started builds the `quotes` Scraper inside it.

## Requirements

| Tool | Version |
| --- | --- |
| Node.js | `>=24.18.0` |
| pnpm | `11.3.0` |

Do not install with npm or Bun. The workspace relies on pnpm's overrides and exact pins.

## Get the SDKs

The SDKs are not on npm yet. They are built as tarballs from the Scwrap repository, and your repository vendors those tarballs.

| Package | Job |
| --- | --- |
| `@scwrap/domain` | Definitions, `Scraper.layer`, `Scraper.run`, Shared errors, HTTP helpers, and the test kit at `@scwrap/domain/testing`. |
| `@scwrap/browser` | The `Browser` Capability. |
| `@scwrap/deploy` | `Deployment.worker`, `Deployment.node`, `Deployment.runner` and the `scwrap` CLI. |
| `@scwrap/client` | The typed instance client. |
| `@scwrap/platform-apify` | Apify Proxy and the Playwright browser providers. |
| `@scwrap/captcha-templates` | The local template captcha solver. |
| `@scwrap/ai-cloudflare` | Workers AI through AI Gateway. |

All are version `0.1.0` and MIT-licensed. In a checkout of the Scwrap repository at the commit your instance runs, build them and pack them into your repository's `vendor/scwrap`:

```sh
pnpm install
pnpm turbo run build
pnpm sdk:pack /path/to/your-scrapers/vendor/scwrap
```

`sdk:pack` writes one tarball per package, such as `scwrap-domain-0.1.0.tgz`. Commit them in your repository. When you replace them with newer tarballs, run `pnpm install --fix-lockfile` in your repository: the lockfile records each tarball's hash, and a frozen install refuses a changed one.

> [!IMPORTANT]
> The SDKs and the instance share exactly one `effect`, `4.0.5`. Every artifact records the SDK version and the Effect version it was built with, and the instance accepts only its own ([How Releases are built](../deploy/how-releases-are-built.md#versions-an-instance-accepts)). When an upgrade of your instance changes either, build and vendor the tarballs again.

## The workspace file

Map every SDK package to its tarball with pnpm overrides.

**Example** (`pnpm-workspace.yaml`)

```yaml
packages:
  - "packages/*"
  - "releases"

allowBuilds:
  esbuild: true

blockExoticSubdeps: false

overrides:
  "@scwrap/ai-cloudflare": "file:vendor/scwrap/scwrap-ai-cloudflare-0.1.0.tgz"
  "@scwrap/browser": "file:vendor/scwrap/scwrap-browser-0.1.0.tgz"
  "@scwrap/captcha-templates": "file:vendor/scwrap/scwrap-captcha-templates-0.1.0.tgz"
  "@scwrap/client": "file:vendor/scwrap/scwrap-client-0.1.0.tgz"
  "@scwrap/deploy": "file:vendor/scwrap/scwrap-deploy-0.1.0.tgz"
  "@scwrap/domain": "file:vendor/scwrap/scwrap-domain-0.1.0.tgz"
  "@scwrap/platform-apify": "file:vendor/scwrap/scwrap-platform-apify-0.1.0.tgz"
  "@effect/platform-node-shared": "4.0.5"
  "playwright-core": "1.63.0"

minimumReleaseAgeExclude:
  - "@scwrap/ai-cloudflare@0.1.0"
  - "@scwrap/browser@0.1.0"
  - "@scwrap/captcha-templates@0.1.0"
  - "@scwrap/client@0.1.0"
  - "@scwrap/deploy@0.1.0"
  - "@scwrap/domain@0.1.0"
  - "@scwrap/platform-apify@0.1.0"
```

Why the less obvious lines are there:

| Setting | Reason |
| --- | --- |
| `allowBuilds: esbuild` | The `scwrap` CLI bundles Releases with esbuild, which installs its binary in a build script. |
| `blockExoticSubdeps: false` | The SDK tarballs depend on each other. Without it, pnpm rejects file dependencies below the top level. |
| `minimumReleaseAgeExclude` | pnpm's release-age check looks the names up on npm, where they do not exist yet. |
| `@effect/platform-node-shared`, `playwright-core` | Their ranges would otherwise resolve to versions newer than the instance's Runner and its `effect`. The Runner provides `effect`, `effect-playwright` and `playwright` to Node releases at run time. |

## The root package.json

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
    "@effect/tsgo": "0.45.0",
    "@scwrap/deploy": "0.1.0",
    "effect": "4.0.5",
    "typescript": "7.0.2"
  }
}
```

- `prepare` patches TypeScript with the Effect language service, so Effect mistakes such as a missing Capability fail `tsc`.
- `pnpm scwrap` runs the [`scwrap` CLI](../deploy/cli.md) with your catalog as the default.
- `effect` is exactly `4.0.5`. In the SDK packages `effect` is an exact peer dependency, and `scwrap deploy` refuses to build against any other version:

```text
Releases build against effect 4.0.6, but the instance shares effect 4.0.5. Install effect 4.0.5 exactly.
```

Copy [`tsconfig.base.json`](../../tsconfig.base.json) from the Scwrap repository to your repository's root. It turns the Effect language service diagnostics into errors.

Then install:

```sh
pnpm install
```

## The layout

```text
your-scrapers/
  package.json          the tools and the scwrap script
  pnpm-workspace.yaml   the tarball overrides
  tsconfig.base.json    copied from the Scwrap repository
  vendor/scwrap/        the SDK tarballs from pnpm sdk:pack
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

Each Scraper owns one package. Its package depends on the SDKs by exact version, such as `"@scwrap/domain": "0.1.0"`, and on `"effect": "4.0.5"`. A Scraper package never imports the deployment SDK, so the same Scraper runs in a test, a script or an instance.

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

## Commands you will use

| Command | Purpose |
| --- | --- |
| `pnpm --filter <package> test` | Run one package's tests. |
| `pnpm --filter <package> build` | Build one package into `dist/`. |
| `pnpm --filter '{./releases}^...' build` | Build every Scraper package the Releases import. |
| `pnpm scwrap` | The deployment CLI for your instance. |

Tests use fake HTTP clients and a local Chromium. They need no cloud credentials.

## Next

[Your first Scraper](your-first-scraper.md) creates the `quotes` package.
