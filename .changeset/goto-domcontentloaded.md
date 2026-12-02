---
"@scwrap/domain": minor
"@scwrap/browser": minor
---

`page.goto` and `navigate` now return once the document is parsed (`domcontentloaded`) instead of waiting for the `load` event, so a Scraper no longer waits on ads and trackers or times out on them. `Page.goto` and `navigate` take an optional `NavigationOptions`; pass `{ waitUntil: "load" }` to wait for every subresource. A Scraper must wait for the content it reads with `page.waitFor`.
