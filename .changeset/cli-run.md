---
"@scwrap/deploy": minor
---

`scwrap run <scraper-id> --input <json>` runs a Scraper, waits for it to end and prints its result record on standard error and its items on standard output as NDJSON; `scwrap results <resultId>` does the same for a Run started earlier. `createDeployer` gains `startRun`, `readResult` and `readItems`.
