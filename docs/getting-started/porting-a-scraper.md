---
title: Port an existing scraper
description: Keep your parser and replace the code around it one step at a time. Compare both versions before switching callers.
---

Save a successful response, a last page and a failure from your current scraper. Copy [the local example](your-first-scraper.md) in `scrapers/`, give it a new ID and add the Worker to the Collection in `index.ts`. Keep the old path available until callers switch.

## Match the old output

Write the [definition](../domain/scraper.md) from a caller's perspective. Turn arguments into an input schema, one row into the output schema and expected failures into [typed errors](../domain/errors.md). Keep the site's schema separate. For example, the quotes API returns an author object, but callers expect a name.

Move your parser into `Scraper.layer`. Return an Effect of items for a single response, or a stream for pagination. Move retries into [Download](../domain/http.md). Keep credentials in [connections and settings](../instance/credentials.md), outside the source.

| If the script uses | Provide |
| --- | --- |
| `fetch` or `requests` | `FetchHttpClient.layer` |
| A proxy agent | [A routed client](../domain/proxied-http-client.md#route-the-whole-implementation) |
| Playwright or Selenium | [A browser](../browser/providing-a-browser.md) |
| A captcha service | [A solver](../domain/captcha-solving.md) |

## Scrapers written in Python

Workers here run TypeScript. Port the parser against your saved responses or temporarily call your own HTTPS service from `Download.json`. With a service you still operate Python, keep its vendor keys there and lose partial results if it returns all rows in one response.

## Switch callers

Replay the saved responses with [FakeSite](../domain/testing.md). Compare item order, missing fields, duplicates and the last request with the old scraper. Check that a refused page fails the run even if earlier rows are valid.

Run both versions on the same live input. Once they agree, [deploy](installation.md), switch callers and move any cron trigger to an [external scheduler](../instance/scheduling.md). Retire the old job so you don't scrape twice.
