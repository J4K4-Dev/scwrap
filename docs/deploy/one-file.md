---
title: One-file Scrapers
description: A Scraper whose Definition, Implementation and Release fit in one TypeScript file needs no project. scwrap check typechecks it and scwrap deploy builds and deploys it.
---

A Scraper that only needs `effect` and the `@scwrap` SDKs can live in one `.ts` file: its Definition, its Implementation and its Release as the default export. The `scwrap` CLI typechecks and builds that file itself, so the file is all you need. No `package.json`, workspace or `tsconfig.json`.

**Example** (`hn-top.ts`, from [`hn-top.ts`](../../packages/deploy/test/fixtures/hn-top.ts))

```ts
import { Deployment } from "@scwrap/deploy";
import {
  Blocked,
  Download,
  RateLimited,
  Scraper,
  SchemaDrift,
  UpstreamDown,
} from "@scwrap/domain";
import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

const Story = Schema.Struct({
  id: Schema.Int,
  title: Schema.NonEmptyString,
  url: Schema.optionalKey(Schema.String),
});

const HnTop = Scraper.make("hn-top", {
  error: Schema.Union([Blocked, RateLimited, SchemaDrift, UpstreamDown]),
  input: Schema.Struct({
    limit: Schema.Int.check(Schema.isBetween({ maximum: 30, minimum: 1 })),
  }),
  output: Story,
});

const api = "https://hacker-news.firebaseio.com/v0";

const HnTopLive = Scraper.layer(HnTop, ({ limit }) =>
  Download.json(`${api}/topstories.json`, Schema.Array(Schema.Int)).pipe(
    Effect.flatMap((ids) =>
      Effect.forEach(
        ids.slice(0, limit),
        (id) => Download.json(`${api}/item/${id}.json`, Story),
        { concurrency: 5 }
      )
    )
  )
);

export default Deployment.worker({
  implementation: HnTopLive,
  module: import.meta.url,
  scraper: HnTop,
  services: FetchHttpClient.layer,
});
```

## Check it

```sh
pnpm dlx @scwrap/deploy@<version> check hn-top.ts
```

`<version>` is the SDK version your instance runs ([Versions an instance accepts](how-releases-are-built.md#versions-an-instance-accepts)). `check` typechecks the file with the same Effect diagnostics a project gets from [`tsconfig.base.json`](../../tsconfig.base.json), so the compile-time checks still hold:

- An Implementation that can fail with an error its Definition does not declare does not compile.
- A Release whose `services` miss a Capability, or whose provider does not cover a location, does not compile ([The instance supplies nothing](releases.md#the-instance-supplies-nothing)).

It prints `hn-top.ts typechecks`, or fails with each diagnostic on the file's own lines:

```text
hn-top.ts does not typecheck:
hn-top.ts(42,3): error TS377034: Missing 'HttpClient' in the expected Layer context. effect(missingLayerContext)
```

## Deploy it

```sh
export SCWRAP_INSTANCE_URL=https://scwrap.example.com
export SCWRAP_INSTANCE_DEPLOYER_TOKEN=…
pnpm dlx @scwrap/deploy@<version> deploy hn-top.ts
```

`deploy <file>` checks the file first, then builds and deploys its Release exactly as a catalog deploy does: the same artifact, digest, [journal](cli.md#the-journal) and `retry`. A [named deployer token](../instance/infrastructure.md#named-tokens) limited to the Scraper's ID is enough. Grants and settings are keyed by Scraper ID on the instance, as for any other Release ([Grants](../instance/credentials.md#grants)).

`npx @scwrap/deploy@<version>` works the same way as `pnpm dlx`.

## What the file may import

Only `effect`, its subpaths, and the seven SDKs: `@scwrap/domain`, `@scwrap/deploy`, `@scwrap/browser`, `@scwrap/platform-apify`, `@scwrap/captcha-templates`, `@scwrap/ai-cloudflare` and `@scwrap/client`, with their subpaths. Anything else, another npm package or a second file of your own, stops `check` and `deploy`:

```text
hn-top.ts imports jpeg-js. A one-file Scraper imports only effect and the @scwrap SDKs (…). Put a Scraper with other imports in a project (Installation, in the Scwrap docs).
```

A Scraper that needs more becomes a package in a [Scraper repository](../getting-started/installation.md). The Worker release rules apply as well: an Effect subpath that `scwrap-sdk.mjs` does not share fails the build ([Supported Effect imports](how-releases-are-built.md#supported-effect-imports)).

## The toolchain

The first `check` or `deploy` of a CLI version installs a toolchain with `npm` into `$XDG_CACHE_HOME/scwrap/toolchain/<version>` (or `$HOME/.cache/scwrap/toolchain/<version>`): the seven SDKs at the CLI's own version, `effect` 4.2.0, TypeScript and `@effect/tsgo`, with install scripts turned off. This takes a few seconds once; later runs reuse it. Delete the directory to install it again.

Each run copies the file into a new directory inside the toolchain, typechecks and builds it there, and removes that directory when it ends.

## Testing it

Tests need Vitest, so they live in a project. To test a one-file Scraper with [`FakeSite`](../domain/testing.md), export its Definition and Implementation from the file and import them from a test file next to it.

## Source

- [one-file.ts](../../packages/deploy/src/one-file.ts): the import check, the toolchain and the typecheck
- [cli.ts](../../packages/deploy/src/cli.ts): `check` and `deploy <file>`
