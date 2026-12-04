---
"@scwrap/client": minor
---

`@scwrap/client/protocol` exports `ScraperDetails`, the answer of the new `GET /scrapers/<id>` route and the MCP `get_scraper` tool: a Release's identity, `deployedAt`, its input, output and error JSON Schemas, its grants and its maximum Run duration. `ScraperCatalog` entries carry an optional `deployedAt`.
