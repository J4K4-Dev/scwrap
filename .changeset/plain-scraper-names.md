---
"@scwrap/deploy": minor
"@scwrap/client": minor
"@scwrap/domain": minor
"@scwrap/instance": minor
---

Drop Scraper ownership. A Scraper ID is now its plain name, the Definition's tag, in one list per instance, and every token sees, runs, reads and updates every Scraper; Runs, deploys and kept sources still record the token that made them. Upgrading the instance renames every `<owner>/<name>` Scraper to its name, keeping its history, sources and Runs, unless two installed Scrapers share a name. Old `<owner>/<name>` IDs keep resolving, on HTTP, MCP, the CLI and in `SCRAPER_SETTINGS`, until an admin runs `scwrap aliases clear`; they are deprecated and go away in 0.18.0.

Removed: `scwrap share`, `scwrap fork`, `--owner` and `SCWRAP_OWNER`, `scwrap connect --share`, `scwrap disconnect --owner`, the `share_scraper` and `fork_scraper` MCP tools, the `owner` parameter of the deploy tools and of `POST /builds`, and `client.scraper(Definition, { owner })`, which now takes only the Definition. Connections all belong to the instance and every Scraper can use them. `@scwrap/client` calls `/scrapers/<id>`, so upgrade the instance before the client.
