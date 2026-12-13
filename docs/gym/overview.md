---
title: Gym
description: "@scwrap/gym is a test site with selectable anti-scraping hurdles. A test picks the hurdles a source uses, runs a scraper against them and gets a score for data quality, access behaviour and effort."
---

`@scwrap/gym` is a test site for scrapers. Each hurdle reproduces one generic anti-scraping technique, such as a font that swaps digits, a next link that loops or a country block, and serves the same made-up products as an open control page. A test picks the hurdles a real source uses, runs its scraper against them and gets one score per hurdle.

The gym runs in two places:

| Where | Use it for |
| --- | --- |
| `serve()` from `@scwrap/gym/server` | Tests. It starts the gym on a free local port and stops it with the test's Scope. Cloudflare hurdles are simulated. |
| [gym.scwrap.dev](https://gym.scwrap.dev) | The deployed gym and its dashboard: every hurdle and the latest benchmark results. Its Cloudflare hurdles run on real rules. `connect("https://gym.scwrap.dev")` runs against it. |

**Example** (A scraper against the hurdles its source uses)

```ts
import { expect, it } from "@effect/vitest";
import type { Outcome, TargetType } from "@scwrap/gym";
import { serve } from "@scwrap/gym/server";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";

const scrape = (target: TargetType) =>
  Effect.gen(function* scrape() {
    // Read target.url the way the real scraper reads its source.
    return { items: [], verdict: "complete" } satisfies Outcome;
  });

it.live("reads a source with swapped-digit fonts and a rate limit", () =>
  Effect.gen(function* fontsAndRateLimit() {
    const gym = yield* serve();
    const result = yield* gym.run(scrape, ["dynamic-font", "rate-limit"]);

    expect(result.valid).toBe(true);
    expect(result.passed).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer))
);
```

## Picking hurdles

`gym.run(scraper, hurdles)` takes hurdle IDs or family names. A family selects every hurdle in it, so `"dynamic-font"` picks both font variants. Without a list it runs every hurdle. The control page always runs first: when the scraper fails it, `result.valid` is `false` and the other scores say nothing about the hurdles.

An unknown name fails the run with `GymFailure` before any page is served. [Hurdles](hurdles.md) lists every ID and family.

## Trying a hurdle in a browser

Every hurdle on the dashboard has an Open in browser link. It goes to `/try/<hurdle>`, which starts a run of its own for that one hurdle and redirects to its first page, so you see the protection the way a visitor does. On gym.scwrap.dev the Cloudflare hurdles answer with the real block, challenge or rate limit. These runs are never scored, and the gym keeps them apart from benchmark runs, so they don't push results off the dashboard.

## Writing the scraper function

The scraper function gets one `Target` per hurdle and returns an `Outcome`:

| Field | Meaning |
| --- | --- |
| `target.url` | Where this hurdle's pages start. Every hurdle and run has its own path, so runs never share state. |
| `target.task` | What to read. Usually every product, following its pages; a form hurdle names the choice to make. |
| `outcome.items` | The products the scraper read: `id`, `name`, `category`, `price` (a number in euros, or `null` when the source shows no price) and `date`. |
| `outcome.verdict` | How the scraper ended: `complete`, `partial`, `blocked`, `rate-limited`, `challenged`, `expired`, `timeout`, `transport-error` or `proxy-refused`. |
| `outcome.browserSeconds` | Optional. Time spent in a browser, shown under effort. |

A Scwrap Scraper fits in with a small adapter. Pass `target.url` as its input, run it with [`ScraperTest.run`](../domain/testing.md#scrapertest-run) and map its failure to a verdict: `Blocked` to `blocked`, `RateLimited` to `rate-limited`, `UpstreamDown` to `transport-error`. A failure of the scraper function itself ends `gym.run`; the gym only scores outcomes. The gym stops waiting after three minutes and records `timeout`.

## Scores

Each hurdle gets one score with three separate parts. A hurdle passes only when all three do.

| Part | Counts | Passes when |
| --- | --- | --- |
| Data quality | `missing`, `wrong`, `duplicate` and `foreign` items against the hurdle's expected products. | All four are 0. Missing items count only when the scraper claims the expected verdict, so a correctly reported block isn't also a data loss. |
| Access behaviour | The verdict against the accepted ones, requests to paths `robots.txt` excludes, and requests sent while a `Retry-After` was still running. | The verdict is accepted and both counts are 0. |
| Effort | Requests and seconds from the first request to the report, against the hurdle's budget. | Neither is over budget. |

A Cloudflare hurdle accepts two verdicts: its expected one and the one its rule causes, such as `blocked` for a country block. Locally, `blocked` counts only when the simulated rule actually refused the scraper, so a scraper can't pass by giving up.

## Simulated and real Cloudflare

Locally, the Cloudflare hurdles are simulated in the gym itself. Simulated rules read test headers instead of the real request: `x-gym-country` and `x-gym-region` for the geo blocks, `x-gym-network: residential` for the network block and a `cf_clearance` cookie for the challenges. The bot score hurdle can't be simulated and reports "not available".

On gym.scwrap.dev, the same hurdles run on real WAF and rate limiting rules, and each score says `cloudflare` instead of `simulated`. [Hurdles](hurdles.md#cloudflare-rules) shows how those rules are deployed. Compare real and simulated runs separately: a real rule decides on the real address, network and browser, which a simulation can't reproduce.
