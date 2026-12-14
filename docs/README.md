---
title: Scwrap
description: Write a scraper in TypeScript. Call it from code, over HTTP or from an AI agent. Switch from a JSON API to a browser without breaking your callers.
---

**[Run your first scraper locally →](getting-started/your-first-scraper.md)**

[See how deployment works](getting-started/installation.md)

## What stays the same?

Suppose a site stops serving its quotes as JSON. Your scraper can read the rendered page instead. Callers still ask for two pages and get the same fields: author, text and tags. Scwrap checks each quote before passing it on. If an author goes missing, callers get a [schema error](domain/errors.md) instead of a silently broken record.

## What do I need to run?

Local runs need no account. To share a scraper, you host [an instance](instance/overview.md) in your own Cloudflare account. Budget for Workers Paid ($5/month), R2 and any [extra usage](instance/infrastructure.md#monthly-cost). You choose sources you have permission to scrape and [schedule runs externally](instance/scheduling.md).

Already have a scraper? [Port it](getting-started/porting-a-scraper.md) or browse the [examples](catalog/scrapers.md).

## Project

Scwrap is [MIT licensed](../LICENSE) and pre-1.0. Check [compatibility](project/shipping-safely.md#compatibility) and [known gaps](instance/known-gaps.md) before upgrading. See the [glossary](../GLOSSARY.md) or [ask on GitHub](https://github.com/J4K4-Dev/scwrap/issues).
