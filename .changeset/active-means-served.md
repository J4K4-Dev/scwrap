---
"@scwrap/instance": patch
---

A deploy answers `active` only once the release Worker serves the new Releases, so a Run started right after it runs the new code instead of answering `unknown_scraper` or failing with "replaced before the Run started". The controller checks the release Worker's generation every second until it answers the new one five times in a row; after 30 seconds without that, the deploy or status read answers 503 `not_served_yet`, and reading it again answers `active` once it is served.
