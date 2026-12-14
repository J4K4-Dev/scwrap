---
title: Domain overview
description: "@scwrap/domain is what a Scraper is written with: the Definition, schema-checked execution, Shared errors, HTTP helpers and the Capability ports."
---

`@scwrap/domain` is the SDK a Scraper package imports. It owns the contract and stays out of everything else: it knows nothing about Cloudflare, deployment or storage, and depends only on `effect`.

Because of that, a Scraper runs the same in a test, in a script and on an instance.

## What it exports

| Export | Job | Page |
| --- | --- | --- |
| `Scraper` | `Scraper.make` declares a Definition, `Scraper.layer` implements one, `Scraper.run` runs one with its input and output checked, `Scraper.rpc` reads its schemas. | [Scraper](scraper.md) |
| `Blocked`, `RateLimited`, `UpstreamDown`, `QuotaExhausted`, `SchemaDrift`, `InvalidInput` | The Shared errors. | [Errors](errors.md) |
| `Download`, `retryHttpClient`, `httpFailure`, `httpStatusFailure`, `isTransientHttpFailure`, `decodeScrapedRecord`, `cleanText`, `clockTime`, `numericDate`, `localTimeToUtc` | Helpers for HTTP sources and for decoding scraped data, text and dates. | [HTTP helpers](http.md) |
| `ProxiedHttpClient`, `ProxyRoute`, `CountryCode` | The Capability for proxy routes. | [Proxied HTTP client](proxied-http-client.md) |
| `Scrape`, `WebSearch` | Fetch or render a document, extract a record or find ranked URLs. | [Managed requests](http.md#managed-requests) |
| `Browser`, `Page`, `BrowserOptions`, `NavigationOptions`, `BrowserError`, `navigate`, `clickUntilChanged` | The Capability for a real browser, and the page helpers. | [The Browser Capability](../browser/browser.md) |
| `TextCaptchaSolver`, `TextCaptcha`, `TextCaptchaReading`, `CaptchaUnreadable`, `firstConfident` | The Capability for text captchas. | [Captcha solving](captcha-solving.md) |
| `FakeSite`, `ScraperTest`, from `@scwrap/domain/testing` | The test kit: a fake site and a typed Run. | [Test kit](testing.md) |

## Choosing a provider

The Scraper asks a Capability for a page, search results or another resource. Its deployment supplies the provider through `services`.

Providers that need a vendor SDK or a browser runtime live in other packages:

| Port | Providers |
| --- | --- |
| `ProxiedHttpClient` | `oxylabsResidential` in `@scwrap/domain` or `apifyProxy` in [`@scwrap/platform-apify`](../providers/apify-proxy.md) |
| `Browser` | `browserRun`, `browserUse`, `surfsky`, `oxylabsBrowser`, `nodeBrowser` and `playwrightBrowser` in [`@scwrap/browser`](../browser/providing-a-browser.md) |
| `TextCaptchaSolver` | The template engine in [`@scwrap/captcha-templates`](../providers/captcha-templates.md); any `DecisionModel` through `TextCaptchaSolver.fromDecisionModel` |

One Capability is not in this package at all: `HttpClient` is Effect's own, from `effect/http`. The `Browser` port names no Playwright type, so a Scraper that opens a browser still depends only on `@scwrap/domain`; Playwright stays in its providers.

## Boundaries

Lint enforces what this package may import:

- `packages/domain` imports only `effect`. Its ports may name `effect/http` types such as `HttpClient`, but never `effect/http-api`, a vendor SDK or Alchemy.
- A Scraper package imports `@scwrap/domain`, browser Scrapers included; its tests may use a provider such as `nodeBrowser`. It never imports `@scwrap/deploy` or an app.

The rule is `scwrap-boundaries/no-core-adapters` in [boundaries.ts](../../packages/oxlint-rules/src/boundaries.ts).

## Source

[`packages/domain/src`](../../packages/domain/src/index.ts) has one file per export. Its tests in [`packages/domain/test`](../../packages/domain/test/scraper-definition.test.ts) are properties over generated Definitions, inputs and failures.
