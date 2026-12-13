---
title: The Browser Capability
description: "Browser from @scwrap/domain gives a Scraper a page in a real browser, opened anywhere or in a country, that closes with its Scope, plus the page helpers every browser Implementation needs."
---

`Browser` is the Capability for sources that need a real browser: pages that render with JavaScript, sites that check for one, flows that need clicks and scrolling.

It is a port in `@scwrap/domain`, next to [`ProxiedHttpClient`](../domain/proxied-http-client.md). A Scraper asks for a page and drives it through a narrow `Page` interface. It never sees Playwright, a vendor or a launch option. Who answers is a provider's business: [Providing a Browser](providing-a-browser.md) covers Cloudflare Browser Run, Browser Use and a local Chromium.

## Opening a page

```ts
static readonly open = (options: BrowserOptions = {}) =>
  opening<never>().use((browser) => browser.open(undefined, options));

static readonly openIn = <Country extends Code>(
  options: BrowserOptions & { readonly location: Country }
) =>
  opening<Country>().use((browser) =>
    browser.open(options.location, options)
  );
```

`open` returns an `Effect<Page, BrowserError, Scope | Browser>`, `openIn` an `Effect<Page, BrowserError, Scope | Browser<Country>>`.

`Browser.open` opens a page in a fresh, isolated browser context, with its own cookies and storage, wherever the provider runs its browser. `Browser.openIn` opens it in a country: `location` is a `CountryCode`, the same ISO 3166-1 alpha-2 codes as a [proxy route](../domain/proxied-http-client.md#countries-are-part-of-the-type).

```ts
const page = yield* Browser.open({ timeout: "15 seconds" });

yield* navigate(page, "https://quotes.toscrape.com/js/", "Quotes");
```

| Part of the type | Meaning |
| --- | --- |
| `Page` | What you drive. See [The page](#the-page). |
| `BrowserError` | What opening the page and every page operation can fail with. Map it to a declared error. |
| `Scope` | The page's lifetime. Its context and browser close when the scope closes. |
| `Browser` or `Browser<Country>` | The requirement: a browser anywhere, or one that can open pages in `Country`. |

## Options

Options are facts about the source that the Scraper states. How they are satisfied is the provider's business.

| Option | Use it when |
| --- | --- |
| `location` (`openIn` only) | The site answers only some countries or shows country-specific content. |
| `timeout` | A `Duration.Input` for every page operation. Providers built on Playwright default to 10 seconds. |
| `timezoneId` | The page renders times in the browser's time zone and your output depends on it. An IANA zone such as `Europe/Paris`. |
| `userAgent` | The site refuses the default or a headless User-Agent. |

**Example** (A source that answers only French addresses and renders Paris times)

```ts
const page = yield* Browser.openIn({
  location: "FR",
  timezoneId: "Europe/Paris",
});
```

A site that refuses other countries, or renders times in the visitor's zone, is a fact about that site, so the options sit in its Scraper's package. The browser vendor and its key do not.

## The location is part of the type

`Browser<Covered>` follows the same pattern as `ProxiedHttpClient<Covered>`: the type parameter names the countries a requirement needs or a provider covers.

- `Browser.open()` requires a plain `Browser`, which is `Browser<never>`: no country at all.
- `Browser.openIn({ location: "FR" })` requires `Browser<"FR">`.
- A provider covers a set of countries. `Browser<"FR" | "US">` satisfies `Browser`, `Browser<"FR">` and `Browser<"US">`.

A provider that covers no country satisfies `Browser.open` only. [Cloudflare Browser Run](providing-a-browser.md#browserrun) is one: it runs its browsers in Cloudflare's network and cannot open a page in a country. A Worker release that wires a France-only Implementation to it fails to type-check at its `implementation:` line:

```ts
export default Deployment.worker({
  implementation: QuotesFranceLive,
  module: import.meta.url,
  scraper: Quotes,
  services: browserRun(),
});
```

```text
Type 'Layer<Handler<"quotes">, never, Browser<"FR">>' is not assignable to type 'Layer<Handler<"quotes">, never, Browser<never>>' with 'exactOptionalPropertyTypes: true'. Consider adding 'undefined' to the types of the target's properties.
  Type 'Browser<"FR">' is not assignable to type 'Browser<never>'.
    Type '"FR"' is not assignable to type 'never'.
Missing 'Browser<"FR">' in the expected Layer context. effect(missingLayerContext)
```

`QuotesFranceLive` calls `Browser.openIn({ location: "FR" })`. With [`browserUse`](providing-a-browser.md#browseruse), which covers every country, the same Release compiles. A location mismatch is caught before anything is built or deployed.

## The page

```ts
export interface NavigationOptions {
  readonly waitUntil?: "commit" | "domcontentloaded" | "load" | "networkidle";
}

export interface Page {
  readonly goto: (
    url: string,
    options?: NavigationOptions
  ) => Effect.Effect<number, BrowserError>;
  readonly evaluate: <A, Arg = undefined>(
    script: (arg: Arg) => A,
    arg?: Arg
  ) => Effect.Effect<Awaited<A>, BrowserError>;
  readonly click: (selector: string) => Effect.Effect<void, BrowserError>;
  readonly waitFor: <Arg = undefined>(
    predicate: string | ((arg: Arg) => boolean),
    arg?: Arg
  ) => Effect.Effect<void, BrowserError>;
}
```

| Method | Does |
| --- | --- |
| `goto(url, options?)` | Opens `url` and returns the HTTP status of the answer, `0` when there was none. `waitUntil` takes Playwright's values: `load`, the default, waits for the page's `load` event, which comes after every image, script, ad and tracker; `domcontentloaded` returns once the HTML is parsed ([Open before load](browser-implementations.md#open-before-load)); `networkidle` waits until no request ran for 500 ms; `commit` returns as soon as the answer starts arriving. It does not judge the status; [`navigate`](#page-helpers) does. |
| `evaluate(script, arg?)` | Runs `script` inside the page and returns its awaited result. |
| `click(selector)` | Clicks the element `selector` matches. |
| `waitFor(predicate, arg?)` | Waits until `predicate`, run inside the page, is true. `predicate` is a function or a JavaScript expression in a string. |

Every operation is bounded by the page's `timeout`.

The functions passed to `evaluate` and `waitFor` are serialized into the page. They cannot use variables or helpers from your module; pass values as the second argument:

```ts
yield* page.waitFor(
  (count) => document.querySelectorAll("li").length === count,
  2
);
```

What they return is unchecked. Decode it with [`decodeScrapedRecord`](../domain/http.md#decodescrapedrecord), as [Writing browser Implementations](browser-implementations.md#read-with-evaluate-then-decode) shows.

## BrowserError

```ts
export class BrowserError extends Schema.TaggedError<BrowserError>()(
  "BrowserError",
  {
    operation: Schema.Literals([
      "open",
      "goto",
      "evaluate",
      "click",
      "waitFor",
    ]),
    reason: Schema.String,
  }
) {}
```

`operation` says which step failed: opening the page, including a provider that is not configured, or one of the page's methods. `reason` is the browser's message. `BrowserError` is not a Shared error, so a Scraper maps it to one of its declared errors ([Map BrowserError](browser-implementations.md#map-browsererror)).

## Page helpers

Next to the port, `@scwrap/domain` holds the two steps every browser Implementation needs. Anything one source needs stays in that Scraper's package.

| Helper | Does | Fails with |
| --- | --- | --- |
| `navigate(page, url, source, options?)` | Opens `url` like `goto`, with the same `options`, and returns the HTTP status of a 2xx answer. | `Blocked` for 401 and 403, `RateLimited` for 429, `UpstreamDown` for any other status, and `BrowserError`. `source` names the site in the reason, as in `Quotes answered 403`. |
| `clickUntilChanged(page, selector, signature, onStall)` | Clicks `selector`, then waits until `signature`, a function evaluated in the page, returns a different string than before the click. | What `onStall` returns when the page did not change, and `BrowserError` when the click or the first evaluation failed. |

**Example** (Load more quotes, and a click that loads nothing is `SchemaDrift`)

```ts
yield* clickUntilChanged(
  page,
  "button.load-more",
  () => String(document.querySelectorAll(".quote").length),
  () =>
    new SchemaDrift({
      reason: "Load more stalled; refusing a truncated result",
      sample: url,
    })
);
```

`signature` is serialized into the page like a function passed to `evaluate`, so it cannot use variables from your module. Choose the smallest thing that must change: a count of rows, the visible row ids or the body text.

## What the Scraper does not decide

A browser Implementation never launches a browser and never names a vendor. The provider decides:

- whether Chromium runs in Cloudflare, at a hosted vendor or on your machine,
- how a `location` becomes an exit address,
- when the underlying browser starts and stops.

That is why the same Implementation runs in a test against a local Chromium and on an instance against a hosted one. [Providing a Browser](providing-a-browser.md) covers the providers.

## Testing with a fake

`Browser.layer<Country>(open, options)` builds a provider from one function, which receives the location (`undefined` for `Browser.open`) and the options. A provider for some countries lists them again in `countries`, because types vanish at run time and [a fallback](providing-a-browser.md#falling-back-to-another-provider) reads the list; one for no location needs no options, and one for every country passes `countries: "all"`. A unit test can hand back a fake `Page`:

```ts
const page: Page = {
  click: () => Effect.void,
  evaluate: () => Effect.die("unused"),
  goto: () => Effect.succeed(200),
  waitFor: () => Effect.void,
};

const inFrance = Browser.layer<"FR">(
  (location) => {
    locations.push(location);

    return Effect.succeed(page);
  },
  { countries: ["FR"] }
);
```

Behaviour that depends on rendering, such as late content, stalls and the step limit, needs a real browser: [`nodeBrowser`](providing-a-browser.md#nodebrowser).

## Dependencies

A browser Scraper needs only `@scwrap/domain` and `effect` at run time. The Release that provides the browser depends on [`@scwrap/browser`](providing-a-browser.md). The Scraper's own tests use `nodeBrowser` from `@scwrap/browser/node`, so its package adds `@scwrap/browser` `0.1.0` and `playwright` `1.65.2` as dev dependencies, and `"lib": ["ES2023", "DOM"]` in its `tsconfig.json` for the code it runs in the page.

## Next

- [Writing browser Implementations](browser-implementations.md): the patterns that keep them reliable.
- [Providing a Browser](providing-a-browser.md): Browser Run, Browser Use and a local Chromium.
- [Adding a browser](../getting-started/adding-a-browser.md): the step-by-step guide.

## Source

- [browser.ts](../../packages/domain/src/browser.ts): the port, `Page` and the page helpers
- [browser-error.ts](../../packages/domain/src/browser-error.ts): `BrowserError`
- [browser.test.ts](../../packages/domain/test/browser.test.ts): locations at run time and in the type
