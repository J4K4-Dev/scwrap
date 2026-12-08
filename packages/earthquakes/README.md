# Earthquakes Scraper

`@scwrap/earthquakes` is the smallest live Scraper: one Definition, one Implementation, one HTTP request to the public USGS feed. It depends on the private domain SDK; deployment belongs to the importing application, not the Scraper.

| Part | Value |
| --- | --- |
| Definition | `Earthquakes` in [definition.ts](src/definition.ts), made with `Scraper.make` |
| Input (`EarthquakeQuery`) | `minMagnitude`: `significant`, `4.5` or `2.5`; `period`: `hour`, `day` or `week` |
| Output (`Earthquake`) | `id`, `time` (ISO UTC), `magnitude`, `place`, `latitude`, `longitude`, `depthKm`, `tsunamiFlag`, `url` |
| Errors | `Blocked`, `QuotaExhausted`, `RateLimited`, `SchemaDrift`, `UpstreamDown` |
| Implementation | `UsgsFeedLive` in [usgs-feed.ts](src/usgs-feed.ts): `GET https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/{minMagnitude}_{period}.geojson`. Requires `HttpClient`. |
| Release | `scwrap/earthquakes`, a Worker release in [instance-earthquakes.ts](../../apps/infra/src/instance-earthquakes.ts) |

USGS data is public domain, keyless, and contains no personal data. The Implementation emits one item per feed event, in feed order; it does not deduplicate. HTTP 402, 403 and 429 fail as `QuotaExhausted`, `Blocked` and `RateLimited`. Every other non-2xx status, including 400 and 404, and every transport error fails as `UpstreamDown`: the feed URL uses only schema-validated enum values, so these are supplier failures, not input the caller must change. A body that is not the expected GeoJSON fails as `SchemaDrift`. Input that fails `EarthquakeQuery`, including unknown fields, fails as `InvalidInput` before any HTTP request.

## Run it in code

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

`Scraper.run` decodes the input, runs `UsgsFeedLive` in process, and encodes every item through the `Earthquake` schema.

## Run it on an instance

`apps/infra/src/instance-earthquakes.ts` declares the Worker release that the production instance runs as `scwrap/earthquakes`; call it with `@scwrap/client`, HTTPS or the instance MCP ([Calling your Scraper](../../docs/getting-started/calling-your-scraper.md)).

Each item looks like this:

```json
{
  "depthKm": 37.466,
  "id": "us6000tzb5",
  "latitude": 29.221,
  "longitude": 130.6125,
  "magnitude": 4.8,
  "place": "112 km S of Koshima, Japan",
  "time": "2026-10-03T06:05:21.157Z",
  "tsunamiFlag": false,
  "url": "https://earthquake.usgs.gov/earthquakes/eventpage/us6000tzb5"
}
```

## Verification

```sh
pnpm --filter @scwrap/earthquakes test
```

The acceptance property runs the Scraper through `Scraper.run` with `UsgsFeedLive` behind a fake `HttpClient`. It generates GeoJSON feeds (including repeated event IDs) and every fault: HTTP statuses, a non-GeoJSON body and a transport error. It checks the requested feed URL, that a valid feed maps to schema-valid `Earthquake` items in feed order, and that each fault fails with its declared error and no items. A second test checks that unsupported queries fail as `InvalidInput` without calling USGS.
