# @scwrap/gym

## 0.21.0

No changes in this release.

## 0.20.0

No changes in this release.

## 0.19.0

No changes in this release.

## 0.18.0

### Minor Changes

- c724336: Add `@scwrap/gym`, a test site with selectable anti-scraping hurdles. `serve()` starts it for a test, `gym.run(scraper, hurdles)` runs a scraper against the chosen hurdles and scores each on data quality, access behaviour and effort, and `edgeRules` turns its Cloudflare hurdles into WAF and rate limiting rules.

### Patch Changes

- 041980e: Write a Cloudflare rule that matches every request on its hurdle's path without a `true` literal, which Cloudflare's rules language rejects.
- 98b9549: Open any hurdle in a browser from the dashboard: `/try/<hurdle>` starts an unscored run for that hurdle and redirects to its first page.
