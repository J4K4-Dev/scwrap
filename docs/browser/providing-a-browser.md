---
title: Providing a Browser
description: Choose an @scwrap/browser provider by runtime, country coverage and connection requirements.
---

A browser Implementation requires `Browser`, or `Browser<Country>` when it opens pages in a country. Its Release provides one from `@scwrap/browser`.

| Provider | Import from | Runs in | Covers |
| --- | --- | --- | --- |
| [`browserRun`](#browserrun) | `@scwrap/browser/browser-run` | A Worker release | No location: `Browser` only. |
| [`browserUse`](#browseruse) | `@scwrap/browser/browser-use` | A Worker release | Every country. |
| [`surfsky`](#surfsky-and-oxylabsbrowser) | `@scwrap/browser/surfsky` | A Worker release | No location, DE or US. |
| [`oxylabsBrowser`](#surfsky-and-oxylabsbrowser) | `@scwrap/browser/oxylabs-browser` | A Worker release | No location, DE or US. |
| [`nodeBrowser`](#nodebrowser) | `@scwrap/browser/node` | Node: tests and scripts | No location. |
| [`playwrightBrowser`](#playwrightbrowser) | `@scwrap/browser` | Wherever its connection works | The countries you name. |

Every provider opens a new browser connection and context for each `Browser.open` or `Browser.openIn` call, and closes both when the caller's `Scope` closes.

A browser Scraper on an instance is a [Worker release](../deploy/releases.md#deployment-worker) with `services: browserRun()`, `services: browserUse()` or [a list of both](#falling-back-to-another-provider). The Scraper's code runs in the release Worker; only Chromium runs elsewhere.

## browserRun

`browserRun` opens pages in [Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/). Each call asks the instance's [front desk](../instance/credentials.md) for a Browser Run session, which goes to the release Worker's `BROWSER` binding ([Bindings](../instance/infrastructure.md#bindings)), and launches a fresh Chromium through it with `@cloudflare/playwright`. It needs a `browser-run` [connection](../instance/credentials.md#connections), which holds no key; without one, opening fails with `BrowserError`. Outside an instance, opening always fails.

**Example** (A Worker release for `QuotesBrowserLive` from [Adding a browser](../browser/browser-implementations.md))

```ts
import { browserRun } from "@scwrap/browser/browser-run";
import { Deployment } from "@scwrap/deploy";
import { Quotes, QuotesBrowserLive } from "./quotes.ts";

export default Deployment.worker({
  implementation: QuotesBrowserLive,
  module: import.meta.url,
  scraper: Quotes,
  services: browserRun(),
});
```

Browser Run needs no key of its own: the binding belongs to the instance's account.

`browserRun` provides `Browser`, which is `Browser<never>`. Browser Run sends requests from Cloudflare's network with headers that identify it as a bot, and it cannot open a page in a country. A Scraper that calls `Browser.openIn` does not compile with it ([The location is part of the type](browser.md#the-location-is-part-of-the-type)). Use it for public pages that accept that traffic.

## browserUse

`browserUse` opens pages in a [Browser Use](https://browser-use.com) cloud Chromium, connected over the Chrome DevTools Protocol. It covers every country: for `Browser.openIn({ location })` it asks Browser Use for a proxy in that country (`proxyCountryCode`, with `GB` sent as `uk`), and for `Browser.open` it asks for none.

**Example** (A Worker release for a Scraper that opens pages in France)

```ts
import { browserUse } from "@scwrap/browser/browser-use";
import { Deployment } from "@scwrap/deploy";
import { Quotes, QuotesFranceLive } from "./quotes.ts";

export default Deployment.worker({
  implementation: QuotesFranceLive,
  module: import.meta.url,
  scraper: Quotes,
  services: browserUse(),
});
```

For each open, `browserUse`:

1. Gets a session with the location's proxy country and a timeout. On an instance it asks the [front desk](../instance/credentials.md), which opens it with the key of the `browser-use` [connection](../instance/credentials.md#connections) the Layer names, `browserUse({ connection: "eu" })`, `"default"` unless given. Outside an instance, such as in a script, `Connection.local` reads `BROWSER_USE_API_KEY` and calls Browser Use itself; without the key, opening fails with `BrowserError`.
2. Creation that is refused, fails or takes more than 30 seconds fails the open with `BrowserError`; it is not retried.
3. Annotates the current span with `browserUse.location` (the country, or `any`) and `browserUse.session.id`.
4. Connects to the session with `@cloudflare/playwright` and opens the page.
5. When the scope closes, stops the session and reads back that it is `stopped`, retrying twice.

On an instance, the [Run owner retries cleanup](../instance/credentials.md#browser-use-sessions-end-with-their-run) for sessions still open at Run end. Browser Use bills until the session stops. Its fallback timeout defaults to 10 minutes:

```ts
browserUse({ timeoutMinutes: 5 })
```

Use a whole number from 1 to 240 for `timeoutMinutes`. Otherwise the instance's front desk rejects the open with `BrowserError`. A longer session timeout never extends the [Run](../instance/http-api.md#run-duration) or its page scope. Set [`maxRunDuration`](../deploy/releases.md#deployment-worker) separately.

## surfsky and oxylabsBrowser

Set `services` to `surfsky()` or `oxylabsBrowser({ connection: "research" })` after [connecting the provider](../instance/credentials.md#connections). Keep `Browser.open`, `Browser.openIn` and the page operations in the Scraper. The location requests an exit country. The Surfsky API region only chooses where the browser runs.

The front desk registers each one-time Surfsky profile with the Run owner before attachment and explicitly stops it on close. If the sandbox disappears, the owner retries failed stops. Keep the connection available until cleanup finishes. Surfsky idle expiry gives no hard deadline. Oxylabs uses the lifetime of the CDP connection and has no separate stop call here. Local Worker fixtures cover both adapters, not live exit locations, provider cleanup after a network failure or billing.

## nodeBrowser

`nodeBrowser` launches a local Chromium with Playwright, for acceptance tests and scripts. It uses Playwright's own Chromium when one is installed (`pnpm --filter <package> exec playwright install chromium`), and `/usr/bin/google-chrome` otherwise. It covers no location.

`prepare` receives each Playwright `BrowserContext` before the page opens. A test uses it to answer every request from fixture pages with `context.route`:

**Example** (`packages/browser/test/node.test.ts`)

```ts
const served = (status: number) =>
  nodeBrowser({
    prepare: async (context) => {
      await context.route("**/*", async (route) => {
        await route.fulfill({ body: page, contentType: "text/html", status });
      });
    },
  });
```

A `prepare` that rejects fails the open with `BrowserError`.

`nodeBrowser` needs `playwright` installed next to `@scwrap/browser`; it is an optional peer dependency. Without `prepare`, the same provider runs a Scraper from a script:

```ts
await Effect.runPromise(
  Scraper.run(Quotes, { maxPages: 2 }).pipe(
    Stream.runCollect,
    Effect.provide(QuotesBrowserLive.pipe(Layer.provide(nodeBrowser())))
  )
);
```

## playwrightBrowser

`playwrightBrowser` builds a provider from any Playwright connection. `nodeBrowser` is built with it, and `browserRun` and `browserUse` open their pages the same way.

```ts
playwrightBrowser<Country>({ connect, prepare? })
```

| Option | Meaning |
| --- | --- |
| `connect(location)` | Returns a Promise of a connected Playwright `Browser`. It receives the location of `openIn`, or `undefined` for `open`. |
| `prepare(context)` | Optional. An Effect run on each new `BrowserContext` before the page opens. |
| `Country` | The countries the provider covers. It defaults to `never`, no location. |
| `countries` | The same countries at run time, for [a fallback](#falling-back-to-another-provider): a list, or `"all"`. Required unless `Country` is `never`. |
| `provider` | Optional. The name a fallback reports in the trace. |

For each open it connects, creates a context with the `timezoneId` and `userAgent` options, runs `prepare`, opens a page and sets the page's default timeout to the `timeout` option, 10 seconds when unset. Every Playwright failure becomes a `BrowserError` with the step's `operation`.

**Example** (A vendor that serves browsers in Germany and France)

```ts
import { playwrightBrowser } from "@scwrap/browser";
import { chromium } from "playwright";

export const vendorBrowser = playwrightBrowser<"DE" | "FR">({
  connect: (location) =>
    chromium.connectOverCDP(
      `wss://browsers.example/session?country=${location ?? "any"}`
    ),
  countries: ["DE", "FR"],
  provider: "vendor",
});
```

Name only the countries the connection really serves. A provider that covers a country it ignores makes a Scraper appear to work from an address the site will later refuse.

## Falling back to another provider

`Browser.firstAvailable(first, second, ...)` lists providers in order. Each `Browser.open` or `Browser.openIn` goes to the first provider that covers its location; when that provider cannot open a browser, the next one tries.

```ts
import { browserRun } from "@scwrap/browser/browser-run";
import { browserUse } from "@scwrap/browser/browser-use";
import { Deployment } from "@scwrap/deploy";
import { Browser } from "@scwrap/domain";
import { Quotes, QuotesBrowserLive } from "./quotes.ts";

export default Deployment.worker({
  implementation: QuotesBrowserLive,
  module: import.meta.url,
  scraper: Quotes,
  services: Browser.firstAvailable(browserUse(), browserRun()),
});
```

Only opening falls back: a missing [connection](../instance/credentials.md#connections), an exhausted quota or a session that would not start. Once a page is open it stays with its provider, and what the site answers, such as a block or a 429, is the Scraper's to report. Each fallback logs a warning in the Run's trace naming the provider that failed and why, and the span `Browser.firstAvailable` records the provider that opened the page in `browser.provider` and the failures before it in `provider.fallback`.

The list covers every country one of its providers covers, and it never opens a located page with a provider that does not cover the location. In the example, `Browser.openIn({ location: "FR" })` tries only Browser Use, while `Browser.open` falls back to Browser Run. A Scraper that opens pages in France therefore compiles with this list, and fails with `BrowserError` when Browser Use is down instead of opening the page in Browser Run from the wrong country.

This is fallback between providers of one Capability: the Scraper runs the same Implementation against the same site. Falling back to another source or Implementation stays out of Scwrap ([One Definition, several Implementations](../domain/scraper.md#scraper-layer)).

## Source

- [browser-run.ts](../../packages/browser/src/browser-run.ts): `browserRun`
- [browser-use.ts](../../packages/browser/src/browser-use.ts): `browserUse`
- [node.ts](../../packages/browser/src/node.ts): `nodeBrowser`
- [playwright.ts](../../packages/browser/src/playwright.ts): `playwrightBrowser` and the `Page` over Playwright
- [node.test.ts](../../packages/browser/test/node.test.ts): a real Chromium through the `Page` API
