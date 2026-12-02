---
"@scwrap/domain": minor
"@scwrap/browser": minor
---

`page.goto` and `navigate` take an optional `NavigationOptions` whose `waitUntil` takes Playwright's values (`load`, `domcontentloaded`, `networkidle`, `commit`). `{ waitUntil: "domcontentloaded" }` returns once the document is parsed instead of waiting for the `load` event, for a site whose ads and trackers delay `load` past the page's `timeout`; the Scraper must then wait for its content with `page.waitFor`. The default still waits for `load`.
