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

Workers run TypeScript. Port against saved responses or temporarily call Python over HTTPS with `Download.json`. You operate the service and keep vendor keys there. An all-rows response loses partial results on failure.

## Switch callers

Replay fixtures with [FakeSite](../domain/testing.md). Compare order, missing fields, duplicates and the last request against the old scraper. A refused page must fail the Run even after valid rows.

Run both on identical live input. Once they agree, [deploy](installation.md), switch callers, move cron to an [external scheduler](../instance/scheduling.md) and retire the old job to avoid duplicate Runs.
