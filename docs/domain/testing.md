---
title: Test kit
description: "@scwrap/domain/testing runs a Scraper once with typed items and a typed failure, and fakes the site behind an HttpClient."
---

Save this as `quotes.test.ts` beside `run.ts` in the [local example](../getting-started/your-first-scraper.md). Run `node --test quotes.test.ts`. The fake site serves one quote, then refuses page two. The test passes only if you get both the quote and the failure, without contacting the site.

| Export | Job |
| --- | --- |
| [`ScraperTest.run`](#scrapertest-run) | Run a Scraper once and return its items and its failure. |
| [`FakeSite.make`](#fakesite) | An `HttpClient` Layer that answers from memory and records what was requested. |
| [`FakeSite.layer`](#fakesite) | The same Layer without the record. |

```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeSite, ScraperTest } from "@scwrap/domain/testing";
import { Effect, Layer } from "effect";
import { Quotes, QuotesApiLive } from "./scrapers/quotes.ts";

test("keeps quotes when page two is refused", async () => {
  const url = "https://quotes.toscrape.com/api/quotes?page=";
  const site = await Effect.runPromise(FakeSite.make({
    [url + 1]: JSON.stringify({
      has_next: true,
      quotes: [{ author: { name: "Jane" }, tags: [], text: "Hello" }],
    }),
    [url + 2]: 403,
  }));
  const run = await Effect.runPromise(
    ScraperTest.run(Quotes, { maxPages: 2 }).pipe(
      Effect.provide(QuotesApiLive.pipe(Layer.provide(site.layer)))
    )
  );
  assert.equal(run.failure?._tag, "Blocked");
  assert.deepEqual(run.items, [{ author: "Jane", tags: [], text: "Hello" }]);
  assert.deepEqual(await Effect.runPromise(site.requests), [url + 1, url + 2]);
});
```

## ScraperTest.run

```ts
ScraperTest.run(definition, input)
```

Runs the Scraper through [`Scraper.run`](scraper.md#scraper-run), the code path an instance uses, and returns an Effect of `{ items, failure }`. It needs the Implementation, which the test provides with its fake Capabilities.

| Field | Meaning |
| --- | --- |
| `items` | Every item the Run delivered, in order, typed by the Definition's output schema. |
| `failure` | `null` when the Run completed. Otherwise the error it ended with: one from the Definition's error union, `InvalidInput` or `SchemaDrift`. |

The Effect itself does not fail. A failed Run is a value, so one test can assert on the failure and on the items delivered before it. Items are collected as they arrive, which is what makes a Partial Run visible.

`input` is typed by the Definition's input schema, in its encoded form. A misspelt field does not compile. To prove that a Run rejects input the schema does not accept, pass it under `// @ts-expect-error`.

`failure` is the error value itself, so a test can compare it whole, with its own fields:

```ts
expect(outcome.failure).toStrictEqual(
  new CaptchaUnsolved({ attempts: maxCaptchaAttempts })
);
```

A defect, such as a bug that throws, is not a failure. It fails the test.

## FakeSite

```ts
FakeSite.make(site)   // Effect of { layer, requests }
FakeSite.layer(site)  // the Layer alone
```

Both build a Layer that provides `HttpClient`. `site` says how the fake answers, in one of two forms.

**Example** (Routes by URL)

```ts
FakeSite.layer({
  "https://source.example/feed": '{"rows":[]}',
  "https://source.example/limited": 429,
  "https://source.example/down": FakeSite.unreachable,
  "https://source.example/page": new Response("<p>ok</p>", {
    headers: { "content-type": "text/html; charset=utf-8" },
  }),
});
```

A URL without a route answers 404.

**Example** (A function of the request)

```ts
FakeSite.layer((url, request) =>
  request.headers.cookie === undefined ? 403 : `<p>${url.pathname}</p>`
);
```

| Reply | The fake answers |
| --- | --- |
| A string | HTTP 200 with that body. |
| A number | That status with an empty body. |
| A `Response` | That response. It can be served any number of times. |
| `FakeSite.unreachable` | A transport error, as when the site cannot be reached. |

`FakeSite.make` also records. `site.requests` is an Effect of the requested URLs, in order. Assert on it to prove what the Scraper asked for and, for invalid input, that it asked for nothing.

## Retries and the test clock

`Download` retries a transient failure after a delay. `it.effect` runs on a test clock, so a test of a retried failure forks the Run, advances the clock with `TestClock.adjust` from `effect/testing` and then joins it. The [Earthquakes acceptance test](../../packages/earthquakes/test/acceptance.test.ts) does this for every fault it generates.

## Other Capabilities

The kit fakes `HttpClient` only. A fake for another Capability is a Layer the test writes:

- [`ProxiedHttpClient`](proxied-http-client.md#write-a-fake-for-tests): a provider that records the routes it was asked for.
- [`Browser`](../browser/providing-a-browser.md#nodebrowser): a real Chromium with routed fixture pages.
- [`TextCaptchaSolver`](captcha-solving.md): a solver scripted with the readings a test needs, as in the [`firstConfident` test](../../packages/domain/test/text-captcha-solver.test.ts).

## Source

- [testing.ts](../../packages/domain/src/testing.ts)
- [scraper-layer.test.ts](../../packages/domain/test/scraper-layer.test.ts) and [download.test.ts](../../packages/domain/test/download.test.ts), which use the kit
