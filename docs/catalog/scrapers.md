---
title: Example Scraper
description: The one example Scraper in the Scwrap repository, earthquakes, its Release, and what its items contain. Your own Scrapers live in your own repository.
---

The Scwrap repository keeps one Scraper, `earthquakes`, as the template for your own. It reads the public USGS earthquake feed with one HTTP request and shows the whole shape: a package that owns its Definition, schemas, Implementation and tests, and a Worker release declared apart from it.

Your own Scrapers live in your Scraper repository, one package each, with their Releases in its `releases` package ([Installation](../getting-started/installation.md)). Each Scraper defines its own input, output and error schemas, even where fields agree with another Scraper's.

## earthquakes

| Part | Value |
| --- | --- |
| Package | [`@scwrap/earthquakes`](../../packages/earthquakes/README.md) |
| Definition | `Earthquakes` in [definition.ts](../../packages/earthquakes/src/definition.ts) |
| Input (`EarthquakeQuery`) | `minMagnitude`: `significant`, `4.5` or `2.5`; `period`: `hour`, `day` or `week` |
| Output (`Earthquake`) | `id`, `time` (ISO UTC), `magnitude`, `place`, `latitude`, `longitude`, `depthKm`, `tsunamiFlag`, `url` |
| Errors | `Blocked`, `QuotaExhausted`, `RateLimited`, `SchemaDrift`, `UpstreamDown` |
| Implementation | `UsgsFeedLive` in [usgs-feed.ts](../../packages/earthquakes/src/usgs-feed.ts). Requires `HttpClient`. |
| Release | `earthquakes`, a Worker release, revision `v1` |

`UsgsFeedLive` fetches `https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/{minMagnitude}_{period}.geojson` and emits one item per feed event, in feed order. HTTP 402, 403 and 429 fail as `QuotaExhausted`, `Blocked` and `RateLimited`; every other non-2xx status and every transport error fails as `UpstreamDown`. A body that is not the expected GeoJSON fails as `SchemaDrift`.

The package also has a `/schema` export with the Definition and schemas alone: `@scwrap/earthquakes/schema` exports `Earthquakes`, `EarthquakeQuery` and `Earthquake`. A caller that only wants types imports that and pulls in no scraping code.

## On the instance

The Release is declared in [instance-earthquakes.ts](../../apps/infra/src/instance-earthquakes.ts) and listed in [instance-scrapers.ts](../../apps/infra/src/instance-scrapers.ts), the Scwrap repository's catalog:

```ts
import { Deployment } from "@scwrap/deploy";
import { Earthquakes, UsgsFeedLive } from "@scwrap/earthquakes";
import { FetchHttpClient } from "effect/http";

export default Deployment.worker({
  implementation: UsgsFeedLive,
  module: import.meta.url,
  scraper: Earthquakes,
  services: FetchHttpClient.layer,
});
```

It provides `FetchHttpClient.layer`, so it fetches directly from Cloudflare.

## Run it in code

**Example** (Running the Earthquakes Scraper in process)

```ts
import { Scraper } from "@scwrap/domain";
import { Earthquakes, UsgsFeedLive } from "@scwrap/earthquakes";
import { Effect, Layer, Stream } from "effect";
import { FetchHttpClient } from "effect/http";

const items = await Effect.runPromise(
  Stream.runCollect(
    Scraper.run(Earthquakes, { minMagnitude: "significant", period: "week" })
  ).pipe(
    Effect.provide(UsgsFeedLive.pipe(Layer.provide(FetchHttpClient.layer)))
  )
);
```

To run it on an instance, call the `earthquakes` Release with the client, HTTPS or MCP ([Calling your Scraper](../getting-started/calling-your-scraper.md)).

## Tests

The [acceptance test](../../packages/earthquakes/test/acceptance.test.ts) runs the Scraper through `ScraperTest.run` against a `FakeSite`, without live network access. It generates whole feeds and every fault with `it.effect.prop`, and advances the test clock through `Download`'s retries.

```sh
pnpm --filter @scwrap/earthquakes test
```
