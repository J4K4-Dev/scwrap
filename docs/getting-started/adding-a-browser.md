---
title: Adding a browser
description: Write a second Implementation that reads JavaScript-rendered pages through the Browser Capability, and release it into the instance's Runner.
---

Some pages have no data until their JavaScript has run. An HTTP client sees an empty shell. For those pages a Scraper needs a real browser.

quotes.toscrape.com has such a variant at [`/js/`](https://quotes.toscrape.com/js/). The quotes are drawn by a script, so `Download.text` finds none. This guide adds an Implementation that reads the rendered pages, tests it in a local Chromium and releases it as a **Node release**.

The Definition still does not change. `Quotes` gets a third Implementation, and callers keep the same input and the same `Quote` items.

## The Capability

`Browser` from `@scwrap/browser` has one method:

```ts
readonly open: (options?: BrowserOptions) =>
  Effect.Effect<Playwright.BrowserContext, Playwright.PlaywrightError, Scope.Scope>
```

`open` gives you a fresh browser context from [effect-playwright](https://github.com/Jobflow-io/effect-playwright), which wraps Playwright's API in Effects. The context closes when its `Scope` closes. Where the browser runs, on your machine or in a hosted session, is up to whoever provides the Capability.

Add the dependencies to `packages/quotes/package.json` and run `pnpm install`:

```json
"dependencies": {
  "@scwrap/browser": "0.1.0"
},
"devDependencies": {
  "@scwrap/platform-apify": "0.1.0",
  "effect-playwright": "0.8.0",
  "playwright": "1.63.0"
}
```

The code that runs inside the page uses `document`, so add the DOM types to `packages/quotes/tsconfig.json`:

```json
"compilerOptions": { "lib": ["ES2023", "DOM"] }
```

## Write the browser Implementation

**Example** (`src/browser.ts`)

```ts
import { Browser, navigate } from "@scwrap/browser";
import {
  decodeScrapedRecord,
  SchemaDrift,
  Scraper,
  UpstreamDown,
} from "@scwrap/domain";
import { Effect, Option, Schema, Stream } from "effect";
import type { Playwright } from "effect-playwright";

import { quotesOrigin } from "./api.js";
import { Quotes } from "./definition.js";
import { Quote } from "./quote.js";

const Rendered = Schema.Struct({
  hasNext: Schema.Boolean,
  quotes: Schema.Array(Quote),
});

const readRendered = Effect.fn("Quotes.readRendered")(function* readRendered(
  page: Playwright.Page,
  number: number
) {
  const url = `${quotesOrigin}/js/page/${number}/`;
  yield* Effect.annotateCurrentSpan("url", url);

  yield* navigate(page, url, "Quotes");

  yield* page
    .locator(".quote")
    .first()
    .waitFor({ timeout: 15_000 })
    .pipe(
      Effect.mapError(
        () =>
          new SchemaDrift({
            reason: "The page rendered no quotes",
            sample: url,
          })
      )
    );

  return yield* page
    .evaluate(() => ({
      hasNext: document.querySelector(".pager .next a") !== null,
      quotes: [...document.querySelectorAll(".quote")].map((quote) => ({
        author: quote.querySelector(".author")?.textContent ?? "",
        tags: [...quote.querySelectorAll(".tag")].map(
          (tag) => tag.textContent ?? ""
        ),
        text: quote.querySelector(".text")?.textContent ?? "",
      })),
    }))
    .pipe(decodeScrapedRecord(Rendered));
});

export const QuotesBrowserLive = Scraper.layer(Quotes, ({ maxPages }) =>
  Stream.unwrap(
    Effect.gen(function* openPage() {
      const browser = yield* Browser;
      const context = yield* browser.open();
      const page = yield* context.newPage;

      return Stream.paginate(1, (number) =>
        readRendered(page, number).pipe(
          Effect.map(({ hasNext, quotes }) => [
            quotes,
            hasNext && number < maxPages
              ? Option.some(number + 1)
              : Option.none(),
          ])
        )
      );
    })
  ).pipe(
    Stream.catchTag("PlaywrightError", ({ cause }) =>
      Stream.fail(
        new UpstreamDown({
          reason: `Browser operation failed: ${String(cause)}`,
        })
      )
    )
  )
);
```

The shape is the same as the HTTP Implementation: read one page, paginate, emit quotes. Four things are specific to browsers.

**Open the browser inside the stream.** `browser.open()` runs inside `Stream.unwrap`, so nothing starts until a Run asks for items, and the context closes when the stream ends, fails or is interrupted. A browser is expensive. Never open one when the Layer is built.

**Wait for content, not for navigation.** A successful navigation says nothing about a page that renders later. The code waits until the first `.quote` exists. If none appears, the page changed, and the Run fails with `SchemaDrift`.

**Decode what comes out of the page.** The function passed to `page.evaluate` runs in the browser, outside your types. `decodeScrapedRecord(Rendered)` checks its answer and turns a mismatch into `SchemaDrift` with a sample.

**Map browser failures to declared errors.** `PlaywrightError` is not in the Definition's error union, so the code would not compile if it could escape. `Stream.catchTag` turns it into `UpstreamDown`. `navigate` opens the page and maps its HTTP status the same way `Download` does.

The requirement is now a browser:

```ts
const QuotesBrowserLive: Layer.Layer<Rpc.Handler<"quotes">, never, Browser>
```

Export it from `src/index.ts`:

```ts
export { QuotesBrowserLive } from "./browser.js";
```

## Provide a browser

`scopedBrowserLayer` turns any Playwright connection into a `Browser`. You tell it how to get a Chromium, and it opens and closes contexts for you.

The Chromium is always yours: one you launch, or a hosted session you connect to. Apify supplies no browsers. `scopedBrowserLayer` lives in `@scwrap/platform-apify` because that package maps a context's [proxy route](#proxy-routes-in-a-browser) to Apify Proxy. A context opened without a route never touches Apify.

**Example** (A local Chromium)

```ts
import { scopedBrowserLayer } from "@scwrap/platform-apify";

const localChromium = scopedBrowserLayer((chromium) =>
  chromium.launch({ args: ["--no-sandbox"], headless: true })
);
```

This needs a Chromium that Playwright can find. Install one with `pnpm --filter @scwrap/quotes exec playwright install chromium`, or pass `executablePath` to `launch`.

Run the Scraper with it, as in the first guide:

```ts
await Effect.runPromise(
  Scraper.run(Quotes, { maxPages: 2 }).pipe(
    Stream.runCollect,
    Effect.flatMap((quotes) => Console.log(quotes.length, quotes[0])),
    Effect.provide(QuotesBrowserLive.pipe(Layer.provide(localChromium)))
  )
);
```

```text
20 {
  author: 'Albert Einstein',
  tags: [ 'change', 'deep-thoughts', 'thinking', 'world' ],
  text: '“The world as we have created it is a process of our thinking. It cannot be changed without changing our thinking.”'
}
```

The same twenty quotes as the API Implementation, read from rendered pages.

## Test it in a real browser

Browser tests run a real Chromium against pages the test serves itself. Playwright's `route` answers every request from memory, so the test never reaches the live site.

**Example** (`test/browser.test.ts`)

```ts
import { expect, it } from "@effect/vitest";
import { Scraper } from "@scwrap/domain";
import { scopedBrowserLayer } from "@scwrap/platform-apify";
import { Effect, Layer, Stream } from "effect";

import { Quotes, QuotesBrowserLive } from "../src/index.js";

const rendered = (number: number, next: boolean) => `<!doctype html>
<div id="quotes"></div>
<ul class="pager"></ul>
<script>
  document.querySelector("#quotes").innerHTML =
    '<div class="quote"><span class="text">Quote ${number}</span>' +
    '<small class="author">Author ${number}</small>' +
    '<a class="tag">first</a><a class="tag">second</a></div>';
  ${next ? `document.querySelector(".pager").innerHTML = '<li class="next"><a href="#">Next</a></li>';` : ""}
</script>`;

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

it.effect("reads rendered quotes page by page", () =>
  Effect.gen(function* renderedPages() {
    const quotes = yield* Scraper.run(Quotes, { maxPages: 2 }).pipe(
      Stream.runCollect,
      Effect.provide(
        QuotesBrowserLive.pipe(
          Layer.provide(
            fixtureBrowser({
              "https://quotes.toscrape.com/js/page/1/": rendered(1, true),
              "https://quotes.toscrape.com/js/page/2/": rendered(2, true),
            })
          )
        )
      )
    );

    expect(quotes).toStrictEqual([
      { author: "Author 1", tags: ["first", "second"], text: "Quote 1" },
      { author: "Author 2", tags: ["first", "second"], text: "Quote 2" },
    ]);
  })
);
```

The fixture pages build their quotes with a script, like the real site. An Implementation that reads the HTML before it has rendered finds nothing and fails the test.

The fixture's callbacks are `async` functions, which the Effect checks normally forbid. Start the file with a directive that turns that check off for it:

```ts
// @effect-diagnostics asyncFunction:off -- Fixture callbacks bridge Playwright's Promise API.
```

## Release it into the Runner

A Worker cannot run Playwright. Code that needs Node is a **Node release**: the instance's Worker keeps the Definition and checks the items, and the code itself runs in the instance's **Runner**, a Container.

A Node release has two modules. Add `@scwrap/platform-apify` `0.1.0` to `releases/package.json` for the node entry.

**Example** (`releases/src/quotes-browser.ts`, the Release)

```ts
import { Deployment } from "@scwrap/deploy";
import { Quotes } from "@scwrap/quotes/schema";

export default Deployment.node({
  module: import.meta.url,
  runner: import("./quotes-browser-node.ts"),
  scraper: Quotes,
});
```

The Release imports the Definition from `./schema` and names its node entry with `runner`. The Worker's bundle leaves the entry out, so it contains no browser code.

**Example** (`releases/src/quotes-browser-node.ts`, the node entry)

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

The node entry is the node-side counterpart of a Worker release: the same three fields, and the same compile-time check that `services` provides every Capability.

- `services` is a function here. The Runner opens a browser for the Run and calls it with the session's `endpoint`, a Chrome DevTools Protocol URL. `cdpBrowserLayer` turns that session into a `Browser`, connected over CDP instead of launched locally.
- By default the Runner starts a fresh hosted [Browser Use](https://browser-use.com) session for the Run and stops it afterwards. `browser: "browser-run"` in the node entry uses a Cloudflare Browser Run session instead ([Providing a browser](../browser/providing-a-browser.md#on-an-instance)). The browser runs remotely; Playwright and your code run in the Runner.
- A node entry whose `services` is a plain Layer gets no browser, and the Runner opens no session for it.
- The Runner reads the items one by one. When it stops reading, the Stream closes and the browser with it.

Only the provider changed between your machine and the instance. `QuotesBrowserLive` is the same code in both.

## One Scraper ID, one Release

A Release's ID is its Definition's ID, and an instance holds one Release per ID. The Worker release and the Node release both have the ID `quotes`, so the catalog can contain only one of them:

```ts
import QuotesBrowserRelease from "./quotes-browser.ts";

const catalog = [QuotesBrowserRelease];

export default catalog;
```

Deploying it replaces the Worker release. Callers keep calling `quotes` with the same input and get the same `Quote` items. Only the digest on their result records changes.

Deploy it the same way as before:

```sh
pnpm --filter '{./releases}^...' build

pnpm scwrap deploy quotes
```

> [!NOTE]
> Each Node Scraper has its own Runner Container, and its Runs share it, also at the same time. See [Runner](../instance/runner.md#one-container-per-scraper).

## Proxy routes in a browser

A browser Implementation states its proxy route when it opens the context:

```ts
const context = yield* browser.open({ proxyRoute: { country: "FR" } });
```

The route is again a fact about the site, and the provider decides how to satisfy it. `scopedBrowserLayer`, and so `cdpBrowserLayer` in the Runner, maps it to [Apify Proxy](../providers/apify-proxy.md).

## Where to go from here

You have built one Scraper three ways:

| Implementation | Capability | Release |
| --- | --- | --- |
| `QuotesApiLive` | `HttpClient` | Worker release |
| `QuotesProxiedLive` | `ProxiedHttpClient<"US">` | Node release with `apifyProxy` |
| `QuotesBrowserLive` | `Browser` | Node release |

The Definition, the tests' shape and the callers stayed the same throughout. More Capabilities follow the same pattern:

- [Captcha solving](../domain/captcha-solving.md): require a `TextCaptchaSolver` and let the Release choose between a template engine and a model.

To go deeper, read the package sections: [Domain](../domain/overview.md) for the contract and its helpers, [Browser](../browser/browser.md) for browser Implementations, [Deploy](../deploy/releases.md) for Releases and the CLI, and [Instance](../instance/overview.md) for what runs your code.
