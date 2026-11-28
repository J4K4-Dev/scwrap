---
title: Providing a Browser
description: scopedBrowserLayer turns any Playwright connection into a Browser - a local Chromium for scripts and tests, a CDP endpoint in the instance's Runner.
---

A browser Implementation requires `Browser`. Something has to provide it. In every case that something is the same function with a different connection.

| Where | Connection | Provided by |
| --- | --- | --- |
| A script on your machine | A Chromium you launch | You, with `scopedBrowserLayer` |
| A test | A launched Chromium with routed fixture pages | The test, with `scopedBrowserLayer` |
| An instance | A CDP endpoint the Runner hands to the node entry | The Release's node entry, with `cdpBrowserLayer` |

## scopedBrowserLayer

```ts
import { scopedBrowserLayer } from "@scwrap/platform-apify";

scopedBrowserLayer(connect)
```

`connect` receives Playwright's `chromium` and returns a connected browser: anything with `newContext` and `close`. `scopedBrowserLayer` returns a Layer for `Browser`.

For every `Browser.open` call it:

1. Connects with your function.
2. Translates the Scraper's `BrowserOptions` into Playwright context options. A `proxyRoute` becomes proxy settings (see [below](#proxy-routes)).
3. Opens a new context and wraps it for effect-playwright.
4. Closes the context and the connection when the caller's `Scope` closes.

Playwright itself is imported only when a browser is opened, so a process that never opens one does not load it.

## A local Chromium

**Example** (Launching Chromium for a script)

```ts
const localChromium = scopedBrowserLayer((chromium) =>
  chromium.launch({ args: ["--no-sandbox"], headless: true })
);

await Effect.runPromise(
  Scraper.run(Quotes, { maxPages: 2 }).pipe(
    Stream.runCollect,
    Effect.provide(QuotesBrowserLive.pipe(Layer.provide(localChromium)))
  )
);
```

Playwright needs a Chromium it can find. Install one with `pnpm --filter <package> exec playwright install chromium`, or pass an `executablePath` to `launch`.

Set `headless: false` while you write an Implementation. Watching the page is the fastest way to see why a wait never finishes.

## A test fixture

A test wraps the launched browser so that every context answers from memory. The object `connect` returns only needs `newContext` and `close`, so the test can decorate both.

**Example** (Serving fixture pages through Playwright's `route`)

```ts
const fixtureBrowser = (pages: Readonly<Record<string, string>>) =>
  scopedBrowserLayer(async (chromium) => {
    const browser = await chromium.launch({
      args: ["--no-sandbox"],
      headless: true,
    });

    return {
      close: async () => {
        await browser.close();
      },
      newContext: async (options) => {
        const context = await browser.newContext(options);

        await context.route("**/*", async (route) => {
          const body = pages[route.request().url()];

          await (body === undefined
            ? route.fulfill({ status: 404 })
            : route.fulfill({ body, contentType: "text/html" }));
        });

        return context;
      },
    };
  });
```

A test can also look for an installed Chrome and pass its `executablePath` to `launch`, so it runs in CI without a Playwright download.

## On an instance

A Node release runs in the instance's Runner. When the release's node entry passes a function as `services`, the Runner opens a browser for the Run and calls the function with the session: `{ endpoint, headers? }`, where `endpoint` is a Chrome DevTools Protocol URL.

`cdpBrowserLayer(session)` is that function. It is `scopedBrowserLayer` connected to the session over CDP, with a 20-second connection timeout.

**Example** (The `quotes` node entry from [Adding a browser](../getting-started/adding-a-browser.md))

```ts
import { Deployment } from "@scwrap/deploy";
import { cdpBrowserLayer } from "@scwrap/platform-apify";
import { Quotes, QuotesBrowserLive } from "@scwrap/quotes";

export default Deployment.runner({
  implementation: QuotesBrowserLive,
  scraper: Quotes,
  services: cdpBrowserLayer,
});
```

The entry's `browser` option chooses where the session comes from:

| `browser` | The session is |
| --- | --- |
| `"browser-use"` (the default) | A fresh [Browser Use](https://browser-use.com) Chromium with French egress, created for this Run and stopped when the Run's items end. Use it for sites that need French or residential traffic. |
| `"browser-run"` | A fresh [Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/) Chromium, closed with the Run's scope. It egresses from Cloudflare's network, identifies itself as a bot and accepts no `proxyRoute`. Use it for public pages that accept that. |

**Example** (The same node entry on Browser Run)

```ts
export default Deployment.runner({
  browser: "browser-run",
  implementation: QuotesBrowserLive,
  scraper: Quotes,
  services: cdpBrowserLayer,
});
```

With Browser Use, the Runner creates the session, hands it to the entry's `services`, and stops the session when the item stream completes, fails or is closed early. A session that cannot be verified as stopped fails the Run, so a leaked paid session is never silent. [Runner](../instance/runner.md) has the details.

The Scraper's code runs in the Runner's Container. Only Chromium is remote.

## Proxy routes

When a Scraper opens a context with a `proxyRoute`, `scopedBrowserLayer` routes that context through [Apify Proxy](../providers/apify-proxy.md).

```ts
const context = yield* browser.open({ proxyRoute: { country: "FR" } });
```

The provider reads the proxy settings from the environment:

| Variable | Meaning |
| --- | --- |
| `APIFY_PROXY_PASSWORD` | The proxy password. Required as soon as a Scraper asks for a route. |
| `SCWRAP_PROXY_GROUPS` | Optional proxy groups, for example `RESIDENTIAL`. |
| `SCWRAP_RUN_ID` | Optional. Names the session of one Run, so it keeps one exit address. The instance Runner sets it per Run. |
| `ACTOR_RUN_ID` | Optional. Names the session of routes with `session: "shared"`, and every session when `SCWRAP_RUN_ID` is unset. |

On an instance these reach the Runner through the `RUNNER_ENV` secret. If a Scraper asks for a route and the password is missing, `open` fails with a `PlaywrightError`, and the Run fails instead of silently going out without a proxy.

The proxy applies to the browser context, not to the connection to the browser. A Browser Use Chromium whose context opens with a `proxyRoute` sends the page's traffic through Apify Proxy, for example a French residential address.

## Writing another provider

`Browser` is a plain service. A provider for another browser vendor is a Layer that implements `open` and returns an effect-playwright context:

```ts
Layer.succeed(Browser, {
  open: (options) => openContextSomewhere(options),
});
```

Honour every option or fail. A provider that ignores `proxyRoute` makes a Scraper appear to work from an address the site will later refuse.

## Source

- [browser.ts](../../packages/platform-apify/src/browser.ts): `scopedBrowserLayer` and `cdpBrowserLayer`
- [proxy.ts](../../packages/platform-apify/src/proxy.ts): the Apify Proxy settings
- [index.ts](../../packages/deploy/src/index.ts): `Deployment.runner` and its `browser` option
