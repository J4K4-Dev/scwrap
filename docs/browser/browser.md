---
title: The Browser Capability
description: "@scwrap/browser gives a Scraper Browser.open, which returns an effect-playwright browser context that closes with its Scope, and the page helpers every browser Implementation needs."
---

`@scwrap/browser` is the Capability for sources that need a real browser: pages that render with JavaScript, sites that check for one, flows that need clicks and scrolling.

The package is deliberately small. It defines the port plus the [page helpers](#page-helpers) every browser Implementation needs.

```ts
export interface BrowserOptions {
  readonly proxyRoute?: ProxyRoute;
  readonly timezoneId?: string;
  readonly userAgent?: string;
}

export class Browser extends Context.Service<
  Browser,
  {
    readonly open: (
      options?: BrowserOptions
    ) => Effect.Effect<
      Playwright.BrowserContext,
      Playwright.PlaywrightError,
      Scope.Scope
    >;
  }
>()("@scwrap/browser/Browser") {}
```

## Browser.open

`open` returns a new, isolated browser context: its own cookies, storage and pages. It is the `BrowserContext` of [effect-playwright](https://github.com/Jobflow-io/effect-playwright), which wraps Playwright's API in Effects.

```ts
const browser = yield* Browser;

const context = yield* browser.open({ timezoneId: "Europe/Berlin" });
const page = yield* context.newPage;

yield* page.goto("https://example.com");
```

| Part of the type | Meaning |
| --- | --- |
| `Playwright.BrowserContext` | What you drive: `newPage`, then `goto`, `locator`, `evaluate` and the rest. |
| `Playwright.PlaywrightError` | What every browser operation can fail with. Map it to a declared error. |
| `Scope.Scope` | The context's lifetime. It closes when the scope closes. |

## Options

Options are facts about the source that the Scraper states. How they are satisfied is the provider's business.

| Option | Use it when |
| --- | --- |
| `proxyRoute` | The site answers only some countries or blocks data-center addresses. Same `ProxyRoute` as the [Proxied HTTP client](../domain/proxied-http-client.md). |
| `timezoneId` | The page renders times in the browser's time zone and your output depends on it. An IANA zone such as `Europe/Paris`. |
| `userAgent` | The site refuses the default or a headless User-Agent. |

**Example** (A source that answers only French addresses and renders Paris times)

```ts
const context = yield* browser.open({
  proxyRoute: { country: "FR" },
  timezoneId: "Europe/Paris",
});
```

A site that refuses other countries, or renders times in the visitor's zone, is a fact about that site, so the options sit in its Scraper's package. The proxy vendor and its password do not.

## Page helpers

Next to the port, the package holds the two steps every browser Implementation needs. Anything one source needs stays in that Scraper's package.

| Helper | Does | Fails with |
| --- | --- | --- |
| `navigate(page, url, source)` | Opens `url` with a 30-second timeout and returns the HTTP status of a 2xx answer. | `Blocked` for 401 and 403, `RateLimited` for 429, `UpstreamDown` for any other status, and `PlaywrightError`. `source` names the site in the reason, as in `Quotes answered 403`. |
| `clickUntilChanged(page, selector, signature, onStall)` | Clicks `selector`, then waits until `signature`, a function evaluated in the page, returns a different string than before the click. The wait uses the page's default timeout. | What `onStall` returns when the page did not change, and `PlaywrightError` when the click itself failed. |

**Example** (Load more quotes, and a click that loads nothing is `SchemaDrift`)

```ts
yield* clickUntilChanged(
  page,
  "button.load-more",
  () => String(document.querySelectorAll(".quote").length),
  () =>
    new SchemaDrift({
      reason: "Load more stalled; refusing a truncated result",
      sample: page.url(),
    })
);
```

`signature` is serialized into the page like a function passed to `page.evaluate`, so it cannot use variables from your module. Choose the smallest thing that must change: a count of rows, the visible row ids or the body text.

## What the Scraper does not decide

A browser Implementation never launches a browser and never names a vendor. The provider decides:

- whether Chromium runs locally, in a container or in a hosted session,
- how a `proxyRoute` becomes proxy settings,
- when the underlying browser process starts and stops.

That is why the same Implementation runs in a test against a local Chromium and on an instance against a hosted one. [Providing a Browser](providing-a-browser.md) covers the providers.

## Why a separate package

`@scwrap/domain` depends only on `effect`. The `Browser` port names effect-playwright types, so it lives in its own package. A Scraper that never opens a browser does not pull in Playwright.

A browser Scraper depends on both:

```json
"dependencies": {
  "@scwrap/browser": "0.1.0",
  "@scwrap/domain": "0.1.0",
  "effect": "4.0.5"
}
```

It needs `effect-playwright` and `playwright` as dev dependencies for the `Playwright` types and for its tests, and `"lib": ["ES2023", "DOM"]` in its `tsconfig.json` for the code it evaluates in the page.

## Next

- [Writing browser Implementations](browser-implementations.md): the patterns that keep them reliable.
- [Providing a Browser](providing-a-browser.md): local Chromium, CDP and the instance's Runner.
- [Adding a browser](../getting-started/adding-a-browser.md): the step-by-step guide.

## Source

- [packages/browser/src/index.ts](../../packages/browser/src/index.ts): the port
- [packages/browser/src/page.ts](../../packages/browser/src/page.ts): the page helpers
