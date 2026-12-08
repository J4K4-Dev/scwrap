---
"@scwrap/instance": minor
"@scwrap/deploy": minor
---

A user forks a Scraper they may run into their own prefix as a private Scraper, such as `scwrap/flashscore` to `christof/flashscore`, with `scwrap fork`, the `fork_scraper` tool on `/mcp` or a `fork` command to `POST /deployments`. The fork runs the same Release at once on its owner's connections, keeps the original's source to edit and deploy, and records the Scraper and Release it came from as `forkedFrom`.
