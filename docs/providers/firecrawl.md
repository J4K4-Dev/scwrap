---
title: Firecrawl
description: "@scwrap/firecrawl reads pages through Firecrawl Cloud or your own Firecrawl server: a page as Markdown, HTML or links, and a site's URLs, through the instance's front desk."
---

`@scwrap/firecrawl` gives a Scraper [Firecrawl](https://www.firecrawl.dev): it renders a page and returns it as Markdown, HTML or links, and it lists a site's URLs. The same `Firecrawl` service works with two providers, Firecrawl Cloud and a Firecrawl server you run yourself, because both speak Firecrawl's v2 API.

| Export | Provides |
| --- | --- |
| `firecrawlExtraction({ prompt, connection? })` | Supplies `Scrape.Extract` from `@scwrap/domain` through the same connection. Supply a `prompt`, a `jsonSchema` or both. |
| `Firecrawl` | The service: `Firecrawl.scrape(url, options?)` and `Firecrawl.map(url, options?)` |
| `firecrawl({ connection? })` | `Firecrawl` through a `firecrawl` [connection](../instance/credentials.md#connections), `"default"` unless named: Firecrawl Cloud, or your own server when the connection has a `url` |

`firecrawl()` requires `Connection<"firecrawl">`, which an instance provides and `Connection.local` provides from `FIRECRAWL_API_KEY` and `FIRECRAWL_URL` outside one. The package uses Effect's HTTP client and no Firecrawl SDK, so a Release built on an instance may import it.

**Example** (A Scraper that reads one page through Firecrawl Cloud)

```ts
import { Deployment } from "@scwrap/deploy";
import { Blocked, QuotaExhausted, RateLimited, Scraper, SchemaDrift, UpstreamDown } from "@scwrap/domain";
import { Firecrawl, firecrawl } from "@scwrap/firecrawl";
import { Effect, Schema } from "effect";

const PageText = Scraper.make("page-text", {
  error: Schema.Union([Blocked, QuotaExhausted, RateLimited, SchemaDrift, UpstreamDown]),
  input: Schema.Struct({ url: Schema.String }),
  output: Schema.Struct({ title: Schema.String, markdown: Schema.String }),
});

const PageTextLive = Scraper.layer(PageText, ({ url }) =>
  Firecrawl.scrape(url, { onlyMainContent: true }).pipe(
    Effect.map((page) => [{ markdown: page.markdown ?? "", title: page.title ?? "" }])
  )
);

export default Deployment.worker({
  implementation: PageTextLive,
  module: import.meta.url,
  scraper: PageText,
  services: firecrawl(),
});
```

## Extract a record

Call `Scrape.extract(url, schema)` with `services: firecrawlExtraction({ prompt: "Return the product name as name" })`. The prompt or JSON schema tells Firecrawl what to return through the [JSON format](https://docs.firecrawl.dev/features/scrape#extract-structured-data) of `POST /v2/scrape`. Your Effect schema checks the returned object locally, just as it does with [the other extraction providers](../domain/http.md#managed-requests). Missing, malformed or mismatched records fail with `SchemaDrift`.

Extraction makes one attempt. Keep `firecrawl()` for page formats, cache controls and site mapping.

## Operations

| Call | Firecrawl route | Returns |
| --- | --- | --- |
| `Firecrawl.scrape(url, options?)` | `POST /v2/scrape` | `ScrapedPage`: `url` (after redirects), `status` (the page's HTTP status), `title`, and `markdown`, `html`, `rawHtml` and `links` for the formats asked for |
| `Firecrawl.map(url, options?)` | `POST /v2/map` | `MappedLink[]`: `url`, `title`, `description` |

`ScrapeOptions`:

| Option | Default | Meaning |
| --- | --- | --- |
| `formats` | `["markdown"]` | Any of `markdown`, `html`, `rawHtml` and `links`. |
| `onlyMainContent` | Firecrawl's, `true` | Leave out headers, navigation and footers. |
| `waitFor`, `timeout` | Firecrawl's | `Duration.Input`s for the post-load wait and page time limit, respectively. |
| `maxAge` | `0` | Maximum cache age. `0` always fetches fresh. |
| `location` | None | Country hint. Cloud uses a local proxy if available, without a `ProxyRoute` guarantee. Self-hosted servers use their own address. |
| `headers` | None | Headers sent to the page, such as cookies. |

`MapOptions` takes `search`, `limit`, `includeSubdomains` and `location`.

For JSON output use `firecrawlExtraction`. `Firecrawl.scrape` omits that format. `Firecrawl` also omits the search and extract endpoints, crawl and batch scrape. Background jobs can keep spending Cloud credits after a Run ends unless the Run owner cancels them, as it does for [Browser Use sessions](../instance/credentials.md#browser-use-sessions-end-with-their-run).

## Failures

Every call fails with one of the Shared errors ([Errors](../domain/errors.md)):

| What happened | Error |
| --- | --- |
| Firecrawl answered 402: the Cloud credits ran out | `QuotaExhausted` |
| Firecrawl answered 429 | `RateLimited` |
| Firecrawl answered 401, a timeout of 2 minutes, a 5xx or a transport failure, or the provider is not configured | `UpstreamDown` |
| The page itself answered 401 or 403 | `Blocked` |
| The page answered 429 | `RateLimited` |
| The page answered another status outside 2xx | `UpstreamDown` |
| Firecrawl answered a body the package does not recognise | `SchemaDrift` |

Firecrawl's own 401 is `UpstreamDown`, not `Blocked`: a rejected key is a fault of the configuration, not of the site. `Firecrawl.scrape` and `Firecrawl.map` retry timeouts, transport failures, 408 and 5xx twice, one and then two seconds later. A front-desk refusal, such as a missing connection, is a transport failure too, so it ends as `UpstreamDown` after the same retries. The 2 minutes run until the response starts. Its body then has 2 minutes of its own; a body that does not finish in time ends as `UpstreamDown` without another request, because Firecrawl has already done the work.

## On an instance

In a Worker release, `firecrawl()` sends every request to the instance's [front desk](../instance/credentials.md) with `firecrawlFetch(connection, request)` and reads no key. The front desk refuses anything but `POST /v2/scrape` and `POST /v2/map`, and sends the request to the connection's `url`, or `https://api.firecrawl.dev` without one, with the connection's key in `Authorization`.

```sh
scwrap connect firecrawl                                            # Firecrawl Cloud
scwrap connect firecrawl --name self --set url=https://fc.example   # your own server
```

A Release picks the self-hosted one with `firecrawl({ connection: "self" })`. Keep them apart on purpose: Firecrawl Cloud is billed and sends the page addresses to a third party, a self-hosted server does neither.

## Self-hosting Firecrawl

A Firecrawl server cannot run inside a Cloudflare instance; it runs on a machine the instance owner controls, and the front desk reaches it over the internet.

- **[Firecrawl Local](https://docs.firecrawl.dev/quickstarts/firecrawl-local)** is one binary, `cargo install firecrawl-local`, that answers `/v2/scrape` and `/v2/map` on port 3002 with no database or queue, and renders pages with the Chrome or Chromium it finds. Run it as `FIRECRAWL_CLOUD=off firecrawl-local serve --host 0.0.0.0 --token <token>`: `FIRECRAWL_CLOUD=off` keeps pages it cannot fetch from going to Firecrawl Cloud, and `--token` is required on any address other than localhost. Enter the same token as the connection's key.
- **[The full self-hosted stack](https://docs.firecrawl.dev/contributing/self-host)**, Docker Compose with Redis, RabbitMQ and Postgres, has no authentication by default. Put it behind a reverse proxy or tunnel that checks a bearer token, and enter that token as the connection's key.

Neither has Firecrawl Cloud's anti-bot proxies, page actions or screenshots. Firecrawl is licensed AGPL-3.0; `@scwrap/firecrawl` contains none of its code and talks to it only over HTTP.

## Testing

Tests provide their own `Firecrawl` with `Layer.succeed(Firecrawl, { scrape, map })` and never call Firecrawl Cloud, whose every page costs a credit. To try an Implementation against real pages without credits, run Firecrawl Local and provide `firecrawl()` with `Connection.local` and `FIRECRAWL_URL=http://localhost:3002`.

## Cost

Firecrawl Cloud bills credits: 1 per scraped page, including pages that answer 403 or 404, and 1 per map call. The free plan has 1,000 credits a month and 2 concurrent requests; see [Firecrawl's pricing](https://www.firecrawl.dev/pricing) for the others. A self-hosted server costs what its machine costs.

## Source

- [firecrawl.ts](../../packages/firecrawl/src/firecrawl.ts): the service and `firecrawl()`
- [credentials.ts](../../packages/platform-cloudflare/src/credentials.ts): the front desk's `firecrawlFetch`
