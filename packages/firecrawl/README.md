# Firecrawl provider

`@scwrap/firecrawl` gives a Scraper the `Firecrawl` service: `Firecrawl.scrape(url, options?)` renders a page and returns it as Markdown, HTML or links, and `Firecrawl.map(url, options?)` lists a site's URLs.

`firecrawl({ connection? })` provides it through a `firecrawl` connection, `"default"` unless named: Firecrawl Cloud, or your own server, such as Firecrawl Local, when the connection has a `url`. On an instance the front desk holds the connection; outside one, `Connection.local` reads `FIRECRAWL_API_KEY` and `FIRECRAWL_URL`.

Use `firecrawlExtraction({ prompt: "Return the product name as name" })` with `Scrape.extract(url, schema)` from `@scwrap/domain` for one schema-checked record. The same connection supports extraction when the server provides Firecrawl's JSON format.

The reference is [Firecrawl](https://scwrap.dev/providers/firecrawl).

## Tests

```sh
pnpm --filter @scwrap/firecrawl test
```

[firecrawl.test.ts](test/firecrawl.test.ts) checks what the providers send through the front desk, how Firecrawl's and the page's statuses become Shared errors, and the direct path to a self-hosted server.
