---
title: Firecrawl
description: "@scwrap/firecrawl reads pages through Firecrawl Cloud or your own Firecrawl server: a page as Markdown, HTML or links, and a site's URLs, through the instance's front desk."
---

`@scwrap/firecrawl` gives a Scraper [Firecrawl](https://www.firecrawl.dev): it renders a page and returns it as Markdown, HTML or links, and it lists a site's URLs. The same `Firecrawl` service works with two providers, Firecrawl Cloud and a Firecrawl server you run yourself, because both speak Firecrawl's v2 API.

| Export | Provides | Grant on an instance | Outside an instance it reads |
| --- | --- | --- | --- |
| `Firecrawl` | The service: `Firecrawl.scrape(url, options?)` and `Firecrawl.map(url, options?)` | | |
| `firecrawlCloud` | `Firecrawl` through Firecrawl Cloud, `https://api.firecrawl.dev` | `firecrawl:cloud` | `FIRECRAWL_API_KEY` |
| `firecrawlSelfHosted` | `Firecrawl` through the instance owner's own Firecrawl server | `firecrawl:self-hosted` | `FIRECRAWL_SELF_HOSTED_URL` and, optionally, `FIRECRAWL_SELF_HOSTED_TOKEN` |

Both providers require an `HttpClient`, such as `FetchHttpClient.layer`. The package uses Effect's HTTP client and no Firecrawl SDK, so a Release built on an instance may import it.

**Example** (A Scraper that reads one page through Firecrawl Cloud)

```ts
import { Deployment } from "@scwrap/deploy";
import { Blocked, QuotaExhausted, RateLimited, Scraper, SchemaDrift, UpstreamDown } from "@scwrap/domain";
import { Firecrawl, firecrawlCloud } from "@scwrap/firecrawl";
import { Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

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
  services: firecrawlCloud.pipe(Layer.provide(FetchHttpClient.layer)),
});
```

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
| `waitFor`, `timeout` | Firecrawl's | `Duration.Input`s: extra wait after the page loads, and Firecrawl's own limit for the page. |
| `maxAge` | `0` | How old a page from Firecrawl's cache may be. `0` always fetches the page fresh. |
| `location` | None | A country code. Firecrawl Cloud uses a proxy in that country only if it has one, so this is a hint, not a guaranteed `ProxyRoute`. A self-hosted server fetches from its own address. |
| `headers` | None | Headers sent to the page, such as cookies. |

`MapOptions` takes `search`, `limit`, `includeSubdomains` and `location`.

Crawl, batch scrape, search, extract and the JSON format are not offered. A crawl or batch is a job that keeps running, and spending Cloud credits, after the call that started it returns, so it would need the Run owner to cancel it when the Run ends, as [Browser Use sessions](../instance/credentials.md#browser-use-sessions-end-with-their-run) are stopped.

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

Firecrawl's own 401 is `UpstreamDown`, not `Blocked`: a rejected key is a fault of the configuration, not of the site. Timeouts, transport failures, 408 and 5xx are tried twice more, one and then two seconds later. A front-desk refusal, such as a missing grant, is a transport failure too, so it ends as `UpstreamDown` after the same retries.

## On an instance

In a Worker release, both providers send every request to the instance's [front desk](../instance/credentials.md) with `firecrawlFetch(provider, request)` and read no credential. The front desk:

1. Refuses the call unless the Scraper holds the provider's own grant, `firecrawl:cloud` or `firecrawl:self-hosted` ([Grants](../instance/credentials.md#grants)).
2. Refuses anything but `POST /v2/scrape` and `POST /v2/map`.
3. Sends the request to the provider's address, replacing any `Authorization` header with the instance's credential.

| Provider | Address | Credential | Both from `RELEASE_ENV` |
| --- | --- | --- | --- |
| `cloud` | `https://api.firecrawl.dev` | `FIRECRAWL_API_KEY` | |
| `self-hosted` | `FIRECRAWL_SELF_HOSTED_URL`, an `http:` or `https:` URL, with any path prefix | `FIRECRAWL_SELF_HOSTED_TOKEN`, if set | |

A provider whose keys are missing is refused with `firecrawl:<provider> is not configured on the instance`. The two grants are separate on purpose: Firecrawl Cloud is billed and sends the page addresses to a third party, a self-hosted server does neither.

## Self-hosting Firecrawl

A Firecrawl server cannot run inside a Cloudflare instance; it runs on a machine the instance owner controls, and the front desk reaches it over the internet.

- **[Firecrawl Local](https://docs.firecrawl.dev/quickstarts/firecrawl-local)** is one binary, `cargo install firecrawl-local`, that answers `/v2/scrape` and `/v2/map` on port 3002 with no database or queue, and renders pages with the Chrome or Chromium it finds. Run it as `FIRECRAWL_CLOUD=off firecrawl-local serve --host 0.0.0.0 --token <token>`: `FIRECRAWL_CLOUD=off` keeps pages it cannot fetch from going to Firecrawl Cloud, and `--token` is required on any address other than localhost. Set the same token as `FIRECRAWL_SELF_HOSTED_TOKEN`.
- **[The full self-hosted stack](https://docs.firecrawl.dev/contributing/self-host)**, Docker Compose with Redis, RabbitMQ and Postgres, has no authentication by default. Put it behind a reverse proxy or tunnel that checks a bearer token, and set that token as `FIRECRAWL_SELF_HOSTED_TOKEN`.

Neither has Firecrawl Cloud's anti-bot proxies, page actions or screenshots. Firecrawl is licensed AGPL-3.0; `@scwrap/firecrawl` contains none of its code and talks to it only over HTTP.

## Testing

Tests provide their own `Firecrawl` with `Layer.succeed(Firecrawl, { scrape, map })` and never call Firecrawl Cloud, whose every page costs a credit. To try an Implementation against real pages without credits, run Firecrawl Local and provide `firecrawlSelfHosted` with `FIRECRAWL_SELF_HOSTED_URL=http://localhost:3002`.

## Cost

Firecrawl Cloud bills credits: 1 per scraped page, including pages that answer 403 or 404, and 1 per map call. The free plan has 1,000 credits a month and 2 concurrent requests; see [Firecrawl's pricing](https://www.firecrawl.dev/pricing) for the others. A self-hosted server costs what its machine costs.

## Source

- [firecrawl.ts](../../packages/firecrawl/src/firecrawl.ts), [cloud.ts](../../packages/firecrawl/src/cloud.ts), [self-hosted.ts](../../packages/firecrawl/src/self-hosted.ts)
- [credentials.ts](../../packages/platform-cloudflare/src/credentials.ts): the front desk's `firecrawlFetch`
