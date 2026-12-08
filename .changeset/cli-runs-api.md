---
"@scwrap/deploy": patch
---

`scwrap run`, `scwrap results` and `scwrap source` call the instance through `HttpApiClient` derived from `@scwrap/client`'s `RunsApi`, which `@scwrap/deploy` now depends on, so `errorStatus` has one definition, re-exported from `@scwrap/deploy/protocol`. The CLI sends a Scraper ID as `/scrapers/<owner>/<name>`, as `@scwrap/client` does, and a bare ID as `scwrap/<name>`; every instance serves that form. Run items stay NDJSON read by hand.
