---
"@scwrap/domain": minor
"@scwrap/browser": minor
"@scwrap/deploy": minor
"@scwrap/firecrawl": minor
"@scwrap/instance": minor
---

Connect Surfsky, ScraperAPI and Oxylabs once per instance. Use Oxylabs Residential with ProxiedHttpClient, open interactive Surfsky and Oxylabs browsers, or request managed pages, ranked search results and schema-checked records. For static HTML with an Oxylabs Web Scraper API (Classic) user, choose `oxylabs-scraper` instead of the bearer-key `oxylabs-web`. Upgrade the instance before installing Releases that use the new connections.

Use `Scrape.fetch` for static pages, `Scrape.render` for finished browser output and `Scrape.extract(url, schema)` for records. Each operation needs only its own provider Layer. Keep `Browser.open` or `Browser.openIn` for live pages. `firecrawlExtraction` uses your existing Firecrawl connection alongside `Firecrawl.scrape` and `Firecrawl.map`.
