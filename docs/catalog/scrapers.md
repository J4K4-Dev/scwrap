---
title: Example Scrapers
description: The two example Scrapers in the Scwrap repository, earthquakes and kitchen-sink, their Releases, and what their items contain. Your own Scrapers live in your own repository.
---

The Scwrap repository keeps two Scrapers. `earthquakes` is the template for your own: it reads the public USGS earthquake feed with one HTTP request and shows the whole shape: a package that owns its Definition, schemas, Implementation and tests, and a Worker release declared apart from it. `kitchen-sink` uses every Capability the SDKs offer, so one Run on an instance shows which of them work there.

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

## kitchen-sink

| Part | Value |
| --- | --- |
| Package | [`@scwrap/kitchen-sink`](../../packages/kitchen-sink/README.md) |
| Definition | `KitchenSink` in [definition.ts](../../packages/kitchen-sink/src/definition.ts) |
| Input (`KitchenSinkInput`) | `checks`: the checks to run, by name. Optional; without it every check but `browser-use` and `firecrawl` runs. |
| Output (`CheckReport`) | One item per check, in the order below: `check`, `capability`, `status` (`passed`, `failed` or `skipped`), `detail`, `durationMs` |
| Errors | `RunTimeout` |
| Implementation | `KitchenSinkLive(providers)` in [kitchen-sink.ts](../../packages/kitchen-sink/src/kitchen-sink.ts). Requires `HttpClient` and `ProxiedHttpClient`; the browsers and the decision model are passed as Layers. |
| Release | `kitchen-sink`, a Worker release, revision `v1` |

| Check | Capability | Passes when |
| --- | --- | --- |
| `settings` | The Scraper's [settings](../instance/credentials.md#settings) and `SCWRAP_RUN_ID` | `SCWRAP_RUN_ID`, `CLOUDFLARE_ACCOUNT_ID` and `SCWRAP_CAPTCHA_GATEWAY_ID` are set. |
| `http` | `HttpClient`, fetching directly | `https://api.ipify.org/?format=json` answers with an address. |
| `proxy` | `ProxiedHttpClient` through `apifyProxy`, grant `proxy:apify` | The same request through the proxy answers with a different address. |
| `captcha-templates` | `TextCaptchaSolver` from `@scwrap/captcha-templates` | A glyph model trained on a sample captcha reads it back. Needs no network. |
| `workers-ai` | `DecisionModel` Clef through `AiGateway`, grant `ai:workers-ai` | Clef answers for the sample captcha. Its reading is in `detail`; a wrong reading still passes, because the check is whether Workers AI answers. |
| `browser-run` | `Browser` through `browserRun`, grant `browser:browser-run` | `https://scwrap.dev/` opens with a 2xx status. |
| `browser-use` | `Browser` through `browserUse`, grant `browser:browser-use` | The same, in one Browser Use session with a 2-minute timeout. Browser Use bills each session, so it runs only when `checks` names it. |
| `firecrawl` | `Firecrawl` through `firecrawlCloud`, grant `firecrawl:cloud` | Firecrawl Cloud scrapes `https://scwrap.dev/` with a 2xx status. It costs a credit, so it runs only when `checks` names it, and it needs `FIRECRAWL_API_KEY` in `RELEASE_ENV`. |

Each check runs on its own with a 90-second limit and becomes one item whatever happens, so a missing grant or a vendor outage shows as a `failed` item with the error in `detail`, and the Run still completes. Every check is also a `KitchenSink.<check>` span with `kitchen_sink.status`.

The instance must grant `kitchen-sink` its four capabilities and give it the settings of the `workers-ai` check:

```sh
SCWRAP_INSTANCE_GRANTS='{"kitchen-sink": ["ai:workers-ai", "browser:browser-run", "browser:browser-use", "proxy:apify"]}'
```

```json
{ "kitchen-sink": { "CLOUDFLARE_ACCOUNT_ID": "0123abcd", "SCWRAP_CAPTCHA_GATEWAY_ID": "scwrap-captcha" } }
```

The Release in [instance-kitchen-sink.ts](../../apps/infra/src/instance-kitchen-sink.ts) provides every provider:

```ts
export default Deployment.worker({
  implementation: KitchenSinkLive({
    browserRun,
    browserUse: browserUseWith({ timeoutMinutes: 2 }),
    decisionModel: clef,
    firecrawl: firecrawlCloud,
  }),
  module: import.meta.url,
  scraper: KitchenSink,
  services: Layer.mergeAll(FetchHttpClient.layer, apifyProxy),
});
```

Run every check but `browser-use` and `firecrawl`, or name the checks you want:

```sh
curl -sS -X POST "$SCWRAP_INSTANCE_URL/scrapers/kitchen-sink/run" \
  -H "Authorization: Bearer $SCWRAP_INSTANCE_RUN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"checks": ["http", "proxy", "browser-use"]}'
```

CI runs it with the default checks after every production deploy and fails when a check fails ([Shipping safely](../project/shipping-safely.md#what-ci-does)).
