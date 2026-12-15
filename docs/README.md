---
title: Scwrap
description: Your AI agent writes scrapers in simple TypeScript you can read and edit. It runs them with browsers and proxies you connect to Scwrap. It can spot failed or slow steps through MCP, fix the code and rerun the scraper to verify the fix.
---

**[Run your first scraper locally →](getting-started/your-first-scraper.md)**

[See how deployment works](getting-started/installation.md)

## How do I set up my repo?

In one repo, use `alchemy.run.ts` to [create your instance](getting-started/installation.md#provision-your-own-instance), then deploy your scrapers as a Collection. If you [use an existing instance](getting-started/installation.md#deploy), your repo only deploys the Collection.

## What do I need to run?

Local runs and builds need no account. [Hosting your own instance](getting-started/installation.md#requirements) requires Cloudflare Workers Paid ($5/month), R2 and a budget for [extra usage](instance/infrastructure.md#monthly-cost). Choose sources you have permission to scrape and [schedule runs externally](instance/scheduling.md).

Already have a scraper? [Port it](getting-started/porting-a-scraper.md) or browse the [examples](catalog/scrapers.md).

## Project

Scwrap is [MIT licensed](../LICENSE) and pre-1.0. Check [compatibility](project/shipping-safely.md#compatibility) and [known gaps](instance/known-gaps.md) before upgrading. See the [glossary](../GLOSSARY.md) or [ask on GitHub](https://github.com/J4K4-Dev/scwrap/issues).
