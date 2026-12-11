---
title: HTTP API
description: Seven routes list, describe and run Scrapers, read the source of their Releases, and read results. Every request carries a user's token, and a Run answers with its result record.
---

Any HTTPS client can use an instance. The [typed client](../client/client.md) and the [MCP server](mcp.md) are built on the routes on this page.

## Authentication

Every request carries a token: a [user's](infrastructure.md#users) token, or the admin token:

```text
Authorization: Bearer <token>
```

A missing or wrong token answers 401 with the [error body](#errors). An admin's token can also change the instance, so give each caller its own user's token, such as `christof/reporting`, instead. Keep a token on servers or in your own browser tab, as the [dashboard](dashboard.md) does. [Tokens](infrastructure.md#tokens) lists which token each route takes.

A Scraper ID is `<owner>/<name>`, such as `scwrap/earthquakes`, and appears in paths as is: `/scrapers/scwrap/earthquakes/run`. A user's token sees their own Scrapers, the `scwrap/` ones and those [shared](infrastructure.md#scraper-ids-and-sharing) as `run` or `edit`: `GET /scrapers` lists only them, and every other Scraper's description, source, run, runs list, results and items answer 404, as if it were not installed. Until an admin runs `scwrap aliases clear`, an old bare ID such as `earthquakes` still resolves to `scwrap/earthquakes`, and answers name the new ID ([Upgrading to users](infrastructure.md#upgrading-to-users)).

## Routes

| Request | Answer |
| --- | --- |
| [`GET /scrapers`](#get-scrapers) | The generation and the installed Release identities. |
| [`GET /scrapers/<id>`](#get-scrapers-lt-id-gt) | One Scraper's Release, schemas and maximum Run duration. |
| [`POST /scrapers/<id>/run`](#post-scrapers-lt-id-gt-run) | Runs a Scraper and returns its result record. |
| [`GET /scrapers/<id>/runs`](#get-scrapers-lt-id-gt-runs) | One Scraper's stored Runs, newest first, a page at a time. |
| [`GET /scrapers/<id>/source`](#get-scrapers-lt-id-gt-source) | The source a Release of one Scraper was built from. |
| [`GET /results/<resultId>`](#get-results-lt-resultid-gt) | A result record. |
| [`GET /results/<resultId>/items`](#get-results-lt-resultid-gt-items) | A result's items as NDJSON. |

The deployment routes, `/deployments` and `/platform-deployments`, are described in [Deployment service](deployment-service.md).

### GET /scrapers

```json
{
  "generation": "…",
  "scrapers": [
    { "deployedAt": 1764852000000, "digest": "…", "id": "scwrap/earthquakes", "owner": "scwrap", "revision": "v1", "sharing": "run" },
    { "deployedAt": null, "digest": "…", "id": "christof/quotes", "owner": "christof", "revision": "v1", "sharing": "private" }
  ]
}
```

`generation` identifies everything installed and changes with every deploy. Every result record carries the `revision` and `digest` of the Release that produced it. `deployedAt` is when that Release was installed, in milliseconds since the epoch, or `null` for a Release installed before the instance recorded it. `owner` is the ID's prefix, and `sharing` is `private`, `run` or `edit`.

### GET /scrapers/&lt;id&gt;

```json
{
  "deployedAt": 1764852000000,
  "digest": "…",
  "errorSchema": { "…": "…" },
  "id": "scwrap/earthquakes",
  "inputSchema": { "…": "…" },
  "maxRunDuration": 600000,
  "outputSchema": { "…": "…" },
  "revision": "v1"
}
```

The installed Release of one Scraper: its identity and `deployedAt` as in `GET /scrapers`, the input, output and error JSON Schemas of its Definition, and its [maximum Run duration](#run-duration) in milliseconds. A Scraper that is not installed, or that the token may not use, answers 404. A Release that cannot describe itself answers 503 with `release_unavailable`.

### POST /scrapers/&lt;id&gt;/run

The body is the raw JSON input of the Scraper.

```sh
curl -sS -X POST "$SCWRAP_INSTANCE_URL/scrapers/scwrap/earthquakes/run" \
  -H "Authorization: Bearer $SCWRAP_INSTANCE_TOKEN" \
  -H "content-type: application/json" \
  -d '{"minMagnitude": "significant", "period": "week"}'
```

The answer comes at once: status 202, the `running` result record, and a `location` header naming `/results/<resultId>`. The Run continues on the instance whether or not the caller stays. Read the record until its `status` is `completed` or `failed`, then read the items.

| Status | Meaning |
| --- | --- |
| 202 | The Run started. The body is its `running` record. |
| 200 | A repeat of an earlier request with the same `Idempotency-Key`. The body is that Run's record as stored now; nothing new ran. |
| 400 | The input does not match the Definition, or the `Idempotency-Key` is malformed. Nothing ran. |
| 404 | No Release with this ID is installed. |
| 409 | The Run for this `Idempotency-Key` is still being handed to its owner. Retry after the `retry-after` seconds with the same key. |
| 422 | This `Idempotency-Key` was already used with a different input. Nothing ran. |
| 503 | The instance could not confirm the start. The Run may already be running. |

#### Idempotency-Key

Send an `Idempotency-Key` header to make the request safe to retry. The key is 1 to 255 printable ASCII characters without spaces; a scheduler can use the job name and its planned time, such as `nightly-2026-11-28`.

```sh
curl -sS -X POST "$SCWRAP_INSTANCE_URL/scrapers/scwrap/earthquakes/run" \
  -H "Authorization: Bearer $SCWRAP_INSTANCE_TOKEN" \
  -H "Idempotency-Key: nightly-2026-11-28" \
  -H "content-type: application/json" \
  -d '{"minMagnitude": "significant", "period": "week"}'
```

- **Same key, same input:** one Run. The first request answers 202; every repeat answers 200 with the same `resultId` and an `idempotent-replayed: true` header.
- **Same key, other input:** 422. Inputs compare as JSON values, so key order and whitespace do not matter.
- **Scope:** a key belongs to one token and one Scraper. Another token, even of the same user, or another Scraper, using the same key starts its own Run.
- **Retention:** a key is kept for 24 hours after its first request. After that, the same key starts a new Run.
- **Interrupted handoff:** after a 503, retry with the same key and input. If the instance already assigned a result ID, the retry resumes that handoff or returns the existing Run. A lost reply does not free the key.

> [!WARNING]
> **Without an `Idempotency-Key`, do not retry a Run whose response was lost.** The Run may already have executed, and its result ID is unknown to you.

### GET /scrapers/&lt;id&gt;/runs

The Scraper's stored Runs, newest first by `startedAt`, one page at a time.

```sh
curl -sS "$SCWRAP_INSTANCE_URL/scrapers/scwrap/earthquakes/runs?limit=20" \
  -H "Authorization: Bearer $SCWRAP_INSTANCE_TOKEN"
```

| Query | Meaning |
| --- | --- |
| `limit` | Optional. 1 to 50 Runs per page. Defaults to 50. Anything else answers 400. |
| `cursor` | Optional. The `nextCursor` of the previous page. |

The answer is `{ "runs": [ <result record>, … ], "nextCursor": "…" }`, with `nextCursor: null` on the last page. Each record is the same as `GET /results/<resultId>` answers. A Run whose result has expired is no longer listed.

### GET /scrapers/&lt;id&gt;/source

The TypeScript files a Release was built from, exactly as they were sent to the [build](deployment-service.md#builds) that deployed it. Read it to fix or extend a Scraper someone else deployed: edit the files and deploy them again.

```sh
curl -sS "$SCWRAP_INSTANCE_URL/scrapers/scwrap/earthquakes/source" \
  -H "Authorization: Bearer $SCWRAP_INSTANCE_TOKEN"
```

| Query | Meaning |
| --- | --- |
| `digest` | Optional. The Release to read, by its digest, such as a rollback target or the `digest` a result record names. Without it, the installed Release, or the newest kept one of a Scraper that is no longer installed. |

```json
{
  "buildId": "…",
  "deployedBy": "admin/default",
  "digest": "…",
  "entry": "earthquakes.ts",
  "files": { "earthquakes.ts": "import { Deployment } from \"@scwrap/deploy\"; …" },
  "id": "scwrap/earthquakes",
  "installed": true,
  "releases": [
    { "digest": "…", "installed": true, "revision": "v2", "storedAt": 1764852000000 },
    { "digest": "…", "installed": false, "revision": "v1", "storedAt": 1764765600000 }
  ],
  "revision": "v2",
  "storedAt": 1764852000000
}
```

| Field | Meaning |
| --- | --- |
| `files`, `entry` | The source by relative path, and the Release file whose default export is the Release. Pass both to `POST /builds` to build it again. A `scwrap-connections.d.ts` the build was sent is left out; the instance writes its own. |
| `id`, `revision`, `digest` | The Release this source built. |
| `installed` | Whether this Release is the one installed now. |
| `buildId`, `deployedBy` | The build that first deployed this Release, and the name of the token that sent it, such as `christof/ci`. |
| `storedAt` | When the instance kept this source, in milliseconds since the epoch. |
| `releases` | Every Release of this Scraper whose source the instance keeps, newest first. |

The instance keeps the source of every Release a build deploys, next to its artifact, for as long as it keeps the artifact ([What is stored where](deployment-service.md#what-is-stored-where)), so a Release a later deploy replaced keeps its source too. A Release deployed before `@scwrap/instance` 0.14.0 has none until it is deployed again: reading it answers 404 `source_not_found`, as does a digest whose source is not kept. A Scraper the token's user may not see answers 404 `unknown_scraper`, and a `digest` that is not 64 hexadecimal characters answers 400 `invalid_digest`.

### GET /results/&lt;resultId&gt;

```json
{
  "count": 12,
  "digest": "…",
  "endedAt": 1795100000000,
  "error": null,
  "implementationDigest": "…",
  "input": { "minMagnitude": "significant", "period": "week" },
  "resultId": "…",
  "revision": "v1",
  "scraper": "scwrap/earthquakes",
  "startedAt": 1795099990000,
  "status": "completed",
  "tokenName": "christof/nightly",
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "traceUrl": "https://grafana.example.com/explore?panes=…4bf92f3577b34da6a3ce929d0e0e4736…"
}
```

| Field | Meaning |
| --- | --- |
| `status` | `running`, `completed` or `failed`. |
| `count` | The number of items checked and stored so far. While running, it trails the Run by up to 100 items or 5 seconds, because items are stored in chunks. |
| `error` | `null`, or the failure as a string of at most 2,000 characters: the error's tag and its reason, such as `"CityNotFound: Open-Meteo knows no place named Zzz"`, without a stack trace. |
| `failure` | Only on a Run that failed with an error from the Definition's error union, or with one the platform raises whether or not the Definition declares it: that error encoded with its schema, such as `{ "_tag": "InvalidInput", "reason": "…" }`. The platform raises `SchemaDrift` for an item that fails the output schema, as `{ "_tag": "SchemaDrift", "reason": "…", "sample": "…" }`; `InvalidInput` for an input the schema rejects; `RunTimeout` for a Run that ran out of time, as `{ "_tag": "RunTimeout", "reason": "Run exceeded its maximum duration of 10m" }`; and `RequestLimitExceeded` for a Run whose requests reached Cloudflare's subrequest limit ([Known gaps](known-gaps.md#runs-and-results)). |
| `digest` | The digest of the Release's Worker module. |
| `implementationDigest` | The digest of the code that ran, the same as `digest`. |
| `startedAt`, `endedAt` | Milliseconds since the epoch. `endedAt` is `null` while running. |
| `tokenName` | The name of the token that started the Run, `<user>/<label>`, such as `christof/nightly`, or `admin/default` for the admin token when no user holds it. Older records may have `default` or none. |
| `traceId`, `traceUrl` | The Run's trace: its 32-hex OTLP trace ID, and a link to it when the instance has a [trace link](tracing.md#linking-a-record-to-its-trace). Only on records of an instance that exports traces. |

A `running` record belongs to a Run that is still executing. Reading it asks the Run's owner; when the owner has died or never existed, the record is first marked `failed` with the error `Run abandoned: its owner stopped before the Run ended`. Its stored items are kept; the items of its last unstored chunk are lost. A Run that a [forced deploy](deployment-service.md#forcing-a-deploy) stopped is `failed` with an error that starts `Run stopped by deploy <deploymentId>`, and keeps every item it produced. One whose owner Cloudflare reset during a deploy anyway is `failed` with an error that starts `Run cut by a deploy`.

An unknown or expired ID answers 404. Results are deleted when the instance's retention runs out, 30 days after they were written by default; [export them](#exporting-results) to keep them longer.

### Run duration

A Run starts as soon as `POST /scrapers/<id>/run` accepts it, each in its own Run owner, so there is no queue and no wait for a slot. How long it may run is set per Release:

| Limit | Value |
| --- | --- |
| Default | 10 minutes, counted from when the Run owner starts the Release. |
| Per Release | `maxRunDuration` on [`Deployment.worker`](../deploy/releases.md#deployment-worker), more than 0 and at most 14 minutes. The CLI refuses a Release outside that range. |
| Ceiling | 14 minutes. The Run owner runs a Run from a Durable Object alarm, which Cloudflare stops after 15 minutes. |

A Run that reaches its limit is interrupted inside its sandbox: its Stream's scope closes, so a browser it opened is closed and a Browser Use session is stopped, before the sandbox reports the timeout. If the sandbox has not ended the Run 30 seconds after the limit, the Run owner ends it with the same failure, stops waiting for it, and stops the Browser Use sessions the Run still holds ([Browser Use sessions end with their Run](credentials.md#browser-use-sessions-end-with-their-run)). The Run ends `failed` with `failure` `{ "_tag": "RunTimeout", "reason": "Run exceeded its maximum duration of <limit>" }` and `error` `"RunTimeout: Run exceeded its maximum duration of <limit>"`. Every item checked before the limit is stored, the last unstored chunk included, and `count` says how many. The instance writes `RunTimeout` whether or not the Definition declares it; declare [`RunTimeout`](../domain/errors.md#shared-errors) so that `client.scraper(Definition).stream` fails with it instead of a `ClientFailure`.

The limit bounds the Release's own work in its sandbox, so a Run's `endedAt` minus `startedAt` is longer: it adds the hand-off to the Run owner and the sandbox start before it, and storing the last chunk and the result record after it, a few seconds in all.

### GET /results/&lt;resultId&gt;/items

The items, one JSON document per line (`application/x-ndjson`), in the order they were produced.

```sh
curl -sS "$SCWRAP_INSTANCE_URL/results/<resultId>/items" \
  -H "Authorization: Bearer $SCWRAP_INSTANCE_TOKEN"
```

Every line has passed the Definition's output schema. For a `failed` result, the lines are the items checked before the failure. For a `running` result, they are a snapshot.

## Errors

Every error answer from `/scrapers`, `/results` and `/mcp` has `content-type: application/json` and the same body:

```json
{ "code": "unknown_scraper", "error": "Unknown scraper" }
```

| Field | Meaning |
| --- | --- |
| `code` | A stable identifier to branch on. New codes can be added; treat an unknown one by its HTTP status. |
| `error` | A message for people. Its wording can change. |
| `reason` | Only on 503 `release_unavailable`: why the Release could not answer, one of the codes below. New codes can be added. |

| Status | `code` | When |
| --- | --- | --- |
| 400 | `invalid_input` | The body is not JSON or does not match the Definition's input schema. Nothing ran. |
| 400 | `invalid_idempotency_key` | The `Idempotency-Key` header is malformed. |
| 400 | `invalid_limit` | The runs list `limit` is not 1 to 50. |
| 400 | `invalid_digest` | The source's `digest` is not a 64-character SHA-256 digest. |
| 401 | `unauthorized` | The bearer token is missing or wrong. |
| 404 | `unknown_scraper` | No Release with this ID is installed, or the token may not use it. |
| 404 | `source_not_found` | The instance keeps no source for that Release ([`GET /scrapers/<id>/source`](#get-scrapers-lt-id-gt-source)). |
| 404 | `not_found` | An unknown or expired result, a Scraper the token may not use on the runs list, or an unknown route. |
| 404 | `unknown_session` | `/mcp` only: the `Mcp-Session-Id` is not one this instance issued. |
| 409 | `run_starting` | The Run for this `Idempotency-Key` is still being handed to its owner. Retry after `retry-after` seconds with the same key. |
| 422 | `idempotency_key_reused` | The `Idempotency-Key` was already used with a different input. Nothing ran. |
| 500 | `instance_failure` | The instance failed unexpectedly. |
| 500 | `stored_result_unreadable` | A stored result record does not decode. |
| 503 | `instance_not_initialized` | The instance has no admin token. |
| 503 | `release_unavailable` | The Release's sandbox could not check the input. Nothing ran. `reason` says why: `artifact_read_failed` (the bucket read failed three times), `artifact_missing`, `artifact_digest_mismatch`, `sandbox_failed` (the sandbox loaded but failed), or `no_sandbox` (the instance runs no sandboxes). |
| 503 | `run_owner_unavailable` | The Run owner did not confirm the handoff. Retry only with the same `Idempotency-Key` and input. |
| 503 | `result_storage_unavailable` | The results bucket, or for a source the artifact bucket, did not answer. |

The schema is `ErrorBody` in [`@scwrap/client/protocol`](../client/client.md#the-protocol). The [deployment routes](deployment-service.md#errors) answer with the same body, and an [MCP tool](mcp.md#errors) that fails carries the same `code`.

## Exporting results

Run records and items are deleted when the instance's result retention runs out: `SCWRAP_INSTANCE_RESULT_RETENTION_DAYS` days after they were written, 30 by default and at most 3650 ([Variables](infrastructure.md#variables)). Changing the setting changes the lifecycle rule for objects already stored too. The instance keeps no archive, so to keep results longer, copy them out before then: page through a Scraper's runs list and save the items of every Run that has ended.

```sh
scraper=scwrap/earthquakes
cursor=""
mkdir -p "export/$scraper"
while :; do
  page=$(curl -sSf "$SCWRAP_INSTANCE_URL/scrapers/$scraper/runs?limit=50${cursor:+&cursor=$cursor}" \
    -H "Authorization: Bearer $SCWRAP_INSTANCE_TOKEN")
  for id in $(jq -r '.runs[] | select(.status != "running") | .resultId' <<<"$page"); do
    [ -e "export/$scraper/$id.ndjson" ] && continue
    jq -c --arg id "$id" '.runs[] | select(.resultId == $id)' <<<"$page" >"export/$scraper/$id.json"
    curl -sSf "$SCWRAP_INSTANCE_URL/results/$id/items" \
      -H "Authorization: Bearer $SCWRAP_INSTANCE_TOKEN" >"export/$scraper/$id.ndjson"
  done
  cursor=$(jq -r '.nextCursor // empty' <<<"$page")
  [ -z "$cursor" ] && break
done
```

Each Run leaves its record as `<resultId>.json` and its items as `<resultId>.ndjson`. Run it more often than the retention, such as daily: it skips Runs it already saved, and a Run still `running` is saved on a later pass. The records' `count` tells you how many lines each items file must have. With the typed client, `client.scraper(Definition).runs` and `items` do the same ([client](../client/client.md#operations)).

## Rate limits

An instance has no rate limiter and no quota of its own. Every request with a valid token is served, and every accepted Run starts at once in its own Run owner, so a caller that starts a thousand Runs gets a thousand Runs, each costing what its Scraper costs ([Monthly cost](infrastructure.md#monthly-cost)). Give each caller its own [token](infrastructure.md#adding-someone) to tell callers apart, and limit callers on your side.

What stops a request is a Cloudflare platform limit ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)). A caller sees one of these:

| Answer | When |
| --- | --- |
| 503 `run_owner_unavailable` | The Run owner did not confirm the handoff. It may already have accepted the Run. Retry only with the same `Idempotency-Key` and input. |
| 503 `release_unavailable` | The Release's sandbox could not check the input. Nothing ran. Its `reason` says why ([Errors](#errors)). |
| 503 `result_storage_unavailable` | R2 refused a read or write. |
| A Cloudflare error page, such as error 1102 `Worker exceeded resource limits` | The release Worker ran out of CPU time or memory for that request. It is HTML, not the instance's JSON. |
| A `failed` Run | A limit hit inside the Run, such as the 10,000 subrequests a Run may make, the Run's maximum duration, or a vendor's limit such as Browser Run's concurrent browsers. The Scraper's error, or the `error` text, says which. |

A Workers spending limit set on the account ([Spend management](https://developers.cloudflare.com/workers/platform/spend-management/)) rejects new invocations once it is reached; callers then see Cloudflare's error instead of the instance's answers.

## Browsers

A page on another origin can call `/scrapers` and `/results` only when the instance lists that origin in `SCWRAP_INSTANCE_BROWSER_ORIGINS` ([Variables](infrastructure.md#variables)), a JSON array of HTTPS origins such as `["https://ops.example.com"]`. For a listed origin those routes answer the `OPTIONS` preflight with 204 and add the CORS headers to every answer: the `Authorization`, `Content-Type` and `Idempotency-Key` request headers are allowed, and `Idempotent-Replayed` and `Location` are exposed. Any other origin gets no CORS headers, so its browser refuses the answers. A token is still required; the list only lets browsers on those origins read the answers. `/mcp` and the deployment routes never answer browsers on other origins. The [dashboard](dashboard.md) on the instance's own origin needs no entry.

## Compatibility

Routes, answers and the result record change only by the rules in [Shipping safely](../project/shipping-safely.md#the-http-api-and-result-records): new fields and routes can appear at any time, so ignore fields you do not know, and nothing is changed or removed without a deprecation through one SDK minor version.

## Other paths

An instance serves no pages of its own, except the [dashboard](dashboard.md) at `/dashboard/` when it is turned on. Any other `GET` or `HEAD` answers `404` without a token, or, when the instance sets `SCWRAP_INSTANCE_REDIRECT_ORIGIN` ([Variables](infrastructure.md#variables)), `301` to the same path and query on that origin. The production instance redirects to the docs at `https://scwrap.dev`. The API paths (`/scrapers`, `/results`, `/mcp`, `/deployments`, `/platform-deployments`, `/internal`) each require their bearer token and answer `401` without it.

## Source

- [runtime.ts](../../packages/platform-cloudflare/src/runtime.ts): `serveRuntimeRequest`
- [error-body.ts](../../packages/platform-cloudflare/src/error-body.ts): the error answers
- [protocol.ts](../../packages/client/src/protocol.ts): `ErrorBody`, `ResultRecord`, `ScraperCatalog`
- [protocol.ts](../../packages/deploy/src/protocol.ts) in `@scwrap/deploy`: `ScraperSource`
- [runtime.test.ts](../../packages/platform-cloudflare/test/runtime.test.ts)
