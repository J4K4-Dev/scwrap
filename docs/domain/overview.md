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
| `ProxiedHttpClient`, `ProxyRoute` | The Capability for proxy routes. | [Proxied HTTP client](proxied-http-client.md) |
| `TextCaptchaSolver`, `TextCaptcha`, `TextCaptchaReading`, `CaptchaUnreadable`, `firstConfident` | The Capability for text captchas. | [Captcha solving](captcha-solving.md) |
| `FakeSite`, `ScraperTest`, from `@scwrap/domain/testing` | The test kit: a fake site and a typed Run. | [Test kit](testing.md) |

## Ports, not providers

Two of these exports are **ports**: `ProxiedHttpClient` and `TextCaptchaSolver`. A port is the interface of a Capability. It says what a Scraper can ask for and nothing about who answers.

Providers live in other packages:

| Port | Providers |
| --- | --- |
| `ProxiedHttpClient` | `apifyProxy` in [`@scwrap/platform-apify`](../providers/apify-proxy.md) |
| `TextCaptchaSolver` | The template engine in [`@scwrap/captcha-templates`](../providers/captcha-templates.md); any `DecisionModel` through `TextCaptchaSolver.fromDecisionModel` |

Two Capabilities are not in this package at all. `HttpClient` is Effect's own, from `effect/http`. `Browser` lives in [`@scwrap/browser`](../browser/browser.md), because it depends on effect-playwright and the domain SDK must not.

## Boundaries

Lint enforces what this package may import:

- `packages/domain` imports only `effect`. Its ports may name `effect/http` types such as `HttpClient`, but never `effect/http-api`, a vendor SDK or Alchemy.
- A Scraper package imports `@scwrap/domain` and, if it needs a browser, `@scwrap/browser`. It never imports `@scwrap/deploy` or an app.

The rule is `scwrap-boundaries/no-core-adapters` in [boundaries.ts](../../packages/oxlint-rules/src/boundaries.ts).

## Source

[`packages/domain/src`](../../packages/domain/src/index.ts) has one file per export. Its tests in [`packages/domain/test`](../../packages/domain/test/scraper-definition.test.ts) are properties over generated Definitions, inputs and failures.
