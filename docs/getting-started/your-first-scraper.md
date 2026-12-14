---
title: Run a scraper locally
description: Read two pages from Quotes to Scrape and print 20 quotes. No account or API key required.
---

<span id="run-it"></span>

Use Node.js 24.18+, pnpm 11.3.0, Git and curl. The [template](https://github.com/J4K4-Dev/scwrap-template) includes both scrapers, **Scwrap 0.19.0** and Effect 4.2.0. If you plan to deploy, create a repository from the template and clone your copy instead.

```sh
git clone https://github.com/J4K4-Dev/scwrap-template.git my-scrapers
cd my-scrapers
pnpm install --frozen-lockfile
curl -fsS https://scwrap.dev/quickstart/run.ts.txt -o run.ts
node run.ts
```

Expected output (shortened):

```text
Albert Einstein: “The world as …”
J.K. Rowling: “It is our choices, …”
…
20 quotes
```

Change `maxPages` in `run.ts` to `1` and rerun `node run.ts` for ten quotes. Try `0`: Scwrap rejects the input before making a request. Set it back to `2`.

## How it works

In `scrapers/quotes.ts`, `Scraper.make` defines what callers can send and receive. `Scraper.layer` reads the site's [JSON](https://quotes.toscrape.com/api/quotes?page=1), turns `author.name` into a string and stops at the last page or your limit. `Deployment.worker` pairs that implementation with an HTTP client for later deployment.

::: details scrapers/quotes.ts
<<< @/public/quickstart/quotes.ts.txt{ts}
:::

::: details run.ts
<<< @/public/quickstart/run.ts.txt{ts}
:::

The local runner supplies Node's `fetch`. [Test the same scraper offline](../domain/testing.md) to see how it keeps the first page when the second returns 403.

## Build the Collection

```sh
pnpm typecheck
pnpm build
```

`pnpm build` writes `bundle.scwrap` without credentials. Only Workers in the Collections exported by `index.ts` ship. The template builds `examples/quotes` and `examples/news/hn-top`. To ship only quotes, remove the `hnTop` import and `news` folder and use `Collection.make("examples", [quotes])`. You can leave both files in `scrapers/`.

[Deploy and call quotes](installation.md) on an existing instance or your own.
