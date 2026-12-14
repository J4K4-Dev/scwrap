---
title: Use an existing instance
description: Deploy a Collection without Cloudflare credentials or maintain an older one-file Cloud Build.
---

Use [scwrap-template](https://github.com/J4K4-Dev/scwrap-template) even for one scraper. [Build the Collection](../getting-started/your-first-scraper.md#build-the-collection), then [register the repository and deploy](../getting-started/installation.md#deploy) with your instance admin. You need no Cloudflare credentials or Alchemy stage.

> [!IMPORTANT]
> The rest of this page covers **deprecated Cloud Build**, still available in 0.19.0. It deploys `quotes` as a standalone Release, separate from `examples/quotes`. Its import restrictions apply to instance builds.

## Check it

Set `SCWRAP_INSTANCE_URL` and `SCWRAP_INSTANCE_TOKEN` [in your environment](cli.md#connecting-to-an-instance). Check the installed names and send the source for a build without deploying it:

```sh
pnpm exec scwrap deployments
pnpm exec scwrap check scrapers/quotes.ts
```

The instance reports type errors against its own SDKs, including missing services. A successful check prints a build ID.

## Deploy it

Every user can update every scraper. If `quotes` already exists, choose a different ID in `Scraper.make` and check again before deploying. To install the exact build you checked, substitute its ID:

```sh
pnpm exec scwrap builds deploy "$BUILD_ID"
```

Wait for `active`, then run `pnpm exec scwrap run --input '{"maxPages":2}' quotes`. For a direct build and deploy, see [scwrap deploy](cli.md#scwrap-deploy).

## What the file may import

`effect`, its subpaths, and the eight SDKs: `@scwrap/domain`, `@scwrap/deploy`, `@scwrap/browser`, `@scwrap/platform-apify`, `@scwrap/captcha-templates`, `@scwrap/ai-cloudflare`, `@scwrap/firecrawl` and `@scwrap/client`, with their subpaths. Beyond those, the instance installs a curated list of npm packages at one pinned version each, today `cheerio` 1.2.0 for parsing HTML ([What a build checks](../instance/deployment-service.md#builds)); pin the same version in your own `package.json` so your tests run against it. The file may also import other `.ts` files of your own by relative path, and packages of your workspace whose `types` point at `.ts` source: the CLI sends those files along and rewrites a workspace package import to a relative one ([What the CLI sends](cli.md#what-the-cli-sends)). Any other package fails the build:

```text
quotes.ts failed to build:
Imports jpeg-js. A Scraper built on the instance imports only effect, the @scwrap SDKs (…), the curated packages (cheerio 1.2.0) and its own files.
```

The Worker release rules apply as well: an Effect subpath that `scwrap-sdk.mjs` does not share fails the build ([Supported Effect imports](how-releases-are-built.md#supported-effect-imports)).

## Testing it

Export the Definition and Implementation and import them from a [test with FakeSite](../domain/testing.md).

## Source

- [client.ts](../../packages/deploy/src/client.ts): `collectSource`, the files the CLI sends, and the build polling
- [cli.ts](../../packages/deploy/src/cli.ts): `check` and `deploy <file>`
- [build-check.ts](../../packages/platform-cloudflare/src/build-check.ts): the import check, the typecheck and the bundle on the instance
