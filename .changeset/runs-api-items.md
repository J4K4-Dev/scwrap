---
"@scwrap/client": minor
"@scwrap/deploy": patch
---

`RunsApi` declares `GET /results/:resultId/items`, a Run's items as an `application/x-ndjson` byte stream, so `HttpApiClient` gives `runs.items({ params: { resultId } })`. `createClient` and the CLI read a Run's items through it; the request and answer are unchanged.
