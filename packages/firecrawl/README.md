# Firecrawl provider

`@scwrap/firecrawl` gives a Scraper the `Firecrawl` service: `Firecrawl.scrape(url, options?)` renders a page and returns it as Markdown, HTML or links, and `Firecrawl.map(url, options?)` lists a site's URLs.

| Export | Provides | Grant on an instance | Outside an instance it reads |
| --- | --- | --- | --- |
| `firecrawlCloud` | `Firecrawl` through Firecrawl Cloud | `firecrawl:cloud` | `FIRECRAWL_API_KEY` |
| `firecrawlSelfHosted` | `Firecrawl` through your own Firecrawl server, such as Firecrawl Local | `firecrawl:self-hosted` | `FIRECRAWL_SELF_HOSTED_URL`, `FIRECRAWL_SELF_HOSTED_TOKEN` |

Both require an `HttpClient`. Inside an instance they send every request to the front desk, which holds the key or server address in `RELEASE_ENV`.

The reference is [Firecrawl](https://scwrap.dev/providers/firecrawl).

## Tests

```sh
pnpm --filter @scwrap/firecrawl test
```

[firecrawl.test.ts](test/firecrawl.test.ts) checks what the providers send through the front desk, how Firecrawl's and the page's statuses become Shared errors, and the direct path to a self-hosted server.
