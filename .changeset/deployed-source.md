---
"@scwrap/instance": minor
"@scwrap/deploy": minor
---

An instance keeps the source of every Release a build deploys, next to its artifact, and returns it to any token that may `read` the Scraper, so an agent or a person can fix a deployed Scraper instead of rewriting it:

- `GET /scrapers/<id>/source` answers the `files` and `entry` the build was sent, the Release's identity, who deployed it, and `releases`, every Release of the Scraper whose source is kept. `?digest=` reads an earlier Release, such as a rollback target.
- The `/mcp` tool `get_scraper_source` does the same for tokens with run tools, and the authoring guide tells agents to start a fix from it.
- `scwrap source <scraper-id> [--digest <digest>] [--out <dir>]` prints the source or writes its files into a new directory. `createDeployer(...).readSource` and the `ScraperSource` schema in `@scwrap/deploy/protocol` back it.

A Release deployed before this version has no kept source until it is deployed again; `scwrap deploy --changed` keeps the source of every catalog Release the instance already runs.
