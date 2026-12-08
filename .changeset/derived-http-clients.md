---
"@scwrap/deploy": patch
"@scwrap/client": patch
---

The CLI's `createDeployer`, `@scwrap/client`'s `createClient` and the controller's `/mcp` tools call the instance through `HttpApiClient`, derived from `ControllerApi`, `BuildsApi` and `RunsApi`. Requests and answers stay the same, so older instances keep working. The bearer token, `redirect: "error"` and the wait on a 503 with `Retry-After` happen once in `transformClient`. The `/mcp` tools hand their requests to the controller in-process, as before. A refused CLI command quotes the instance's `{ code, error, reason }` answer; other fields of the error body are no longer printed.
