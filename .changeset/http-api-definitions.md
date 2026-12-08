---
"@scwrap/deploy": minor
"@scwrap/client": minor
---

`@scwrap/deploy/protocol` exports `ControllerApi` and `BuildsApi`, and `@scwrap/client/protocol` exports `RunsApi`: Effect `HttpApi` definitions of an instance's routes, with today's paths, bodies and status codes. `HttpApiClient.makeWith(BuildsApi, { baseUrl, httpClient })` gives a typed client; set the bearer token in `transformClient`. An error answer decodes to `{ code, error, reason?, status }`.
