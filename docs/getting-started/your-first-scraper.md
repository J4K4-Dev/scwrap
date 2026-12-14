---
title: Run a scraper locally
description: Read two pages from Quotes to Scrape and print 20 quotes. No account or API key required.
---

<span id="run-it"></span>

Use Node.js 24.18+, pnpm 11.3.0, Git and curl. This guide uses the [template](https://github.com/J4K4-Dev/scwrap-template) with **Scwrap 0.18.0** and Effect 4.2.0.

```sh
git clone https://github.com/J4K4-Dev/scwrap-template.git my-scrapers
cd my-scrapers
pnpm install
base=https://scwrap.dev/quickstart
curl -fsS "$base/quotes.ts.txt" -o scrapers/quotes.ts
curl -fsS "$base/run.ts.txt" -o run.ts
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

Ready to share it? [Deploy and call quotes](installation.md) from this directory.
