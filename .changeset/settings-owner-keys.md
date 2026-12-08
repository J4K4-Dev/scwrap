---
"@scwrap/instance": minor
---

Breaking: `SCRAPER_SETTINGS` entries match only the full Scraper ID, such as `scwrap/cbf-bid-publications`. An entry under a bare ID from before the owner-prefix rename no longer reaches its Scraper; rename its key and set the secret again with `scwrap secrets set SCRAPER_SETTINGS`.
