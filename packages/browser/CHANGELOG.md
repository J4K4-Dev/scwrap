# @scwrap/browser

## 0.7.0

### Patch Changes

- @scwrap/domain@0.7.0

## 0.6.0

### Minor Changes

- 62fe26f: `page.goto` and `navigate` take an optional `NavigationOptions` whose `waitUntil` takes Playwright's values (`load`, `domcontentloaded`, `networkidle`, `commit`). `{ waitUntil: "domcontentloaded" }` returns once the document is parsed instead of waiting for the `load` event, for a site whose ads and trackers delay `load` past the page's `timeout`; the Scraper must then wait for its content with `page.waitFor`. The default still waits for `load`.

### Patch Changes

- Updated dependencies [62fe26f]
  - @scwrap/domain@0.6.0
