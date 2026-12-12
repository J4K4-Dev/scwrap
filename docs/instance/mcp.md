---
title: MCP server
description: Every instance serves one MCP server at /mcp. Every user's token lists Scrapers, reads their schemas and source, runs them and reads the items, checks, deploys, shares, forks, removes and rolls back Scrapers, reads deployment state, manages provider connections and their own tokens, each on the Scrapers their user may reach.
---

An instance serves one [Model Context Protocol](https://modelcontextprotocol.io) server at `/mcp`. It gives an AI agent the same abilities as the HTTP API and the deployment service, as tools. Every agent connects to the same URL; which Scrapers it reaches follows the user of its token ([Who sees which tools](#who-sees-which-tools)).

## Connect

Add a remote MCP server to your agent:

| Setting | Value |
| --- | --- |
| URL | `https://<instance>/mcp`, for production `https://scwrap.j4k4.dev/mcp` |
| Header | `Authorization: Bearer <token>`: a [user's](infrastructure.md#users) token, such as `christof/hermes`, or the admin token |
| Transport | Streamable HTTP, MCP protocol `2026-07-28` or `2025-11-25` |

A client on `2026-07-28` sends every request on its own, with no session. A client on `2025-11-25`, such as one built on `@modelcontextprotocol/sdk` 1.x, starts with `initialize` and gets an `Mcp-Session-Id`, which it sends with every later request. A client that offers an older revision in `initialize` is answered with `2025-11-25`. Give each instance its own server name, so an agent connected to two instances can tell them apart.

### Who sees which tools

Every token sees every tool. Within a tool, the token acts as its user, as on HTTP: it reaches only the Scrapers its user may ([Users](infrastructure.md#users)). `add_user`, and `create_token` or `revoke_token` with another `user`, need an admin; a user who is not an admin gets status 403.

Give each agent its own token with `create_token`, such as `christof/hermes`, so you can revoke it alone.

## Tools

| Tool | Does | Read-only | Group |
| --- | --- | --- | --- |
| `list_scrapers` | Lists the installed Release identities and the generation. | Yes | Run |
| `get_scraper` | Returns what [`GET /scrapers/<id>`](http-api.md#get-scrapers-lt-id-gt) does: one Release's identity, when it was deployed, the input, output and error JSON Schemas of its Definition and its maximum Run duration. | Yes | Run |
| `get_scraper_source` | Returns what [`GET /scrapers/<id>/source`](http-api.md#get-scrapers-lt-id-gt-source) does: the files a Release was built from, the installed one or one by `digest`, and the Releases whose source is kept. | Yes | Run |
| `run_scraper` | Runs a Scraper and returns its result record with the first page of items; `scwrap run` does the same from a terminal. | No | Run |
| `get_run` | Returns a result record by `resultId`. | Yes | Run |
| `list_runs` | Lists one Scraper's result records, newest first, up to 50 per page. | Yes | Run |
| `get_run_items` | Returns one page of a finished result's items. | Yes | Run |
| `get_authoring_guide` | Returns how to write a Scraper this instance builds: `Scraper.make`, `Scraper.layer`, `Download`, `Deployment.worker` with its `revision` and `maxRunDuration`, the Capabilities with the [connection](credentials.md#connections) each needs, the imports a file may use, that a fix starts from the deployed source `get_scraper_source` returns, how long builds take, and the [`hn-top.ts`](../deploy/one-file.md) example. | Yes | Deploy |
| `check_scraper` | Typechecks and bundles a Scraper on the instance, without deploying it. | Yes | Deploy |
| `deploy_build` | Deploys a passed build by its `buildId`, through [`POST /builds/<buildId>/deploy`](deployment-service.md#routes), without building it again, as `scwrap builds deploy` does. | No, idempotent | Deploy |
| `deploy_batch` | Deploys passed `check_scraper` builds together through [`POST /builds/batch`](deployment-service.md#batch-activation). Pass their `buildIds` and a new `batchId`. Reuse the same arguments on retry. Poll `get_deployment` if pending. | No, idempotent | Deploy |
| `deploy_scraper` | Builds a Scraper like `check_scraper` and deploys the Release it built. | No, idempotent | Deploy |
| `get_build` | Reads a build by `buildId`. | Yes | Deploy |
| `get_build_log` | Returns what [`GET /builds/<buildId>/log`](deployment-service.md#reading-builds) does: a build's steps with their seconds, the bundler's output, why a broken build stopped, and its diagnostics. | Yes | Deploy |
| `list_builds` | Returns what [`GET /builds`](deployment-service.md#reading-builds) does: the token's recent builds, newest first, with status, entry, files and Scraper. | Yes | Deploy |
| `remove_scraper` | Removes an installed Release, as `scwrap remove` does. | No | Deploy |
| `share_scraper` | Sets who may use a Scraper the user owns, `private`, `run` or `edit`, as `scwrap share` does, through [`POST /deployments`](deployment-service.md#routes) ([Scraper IDs and sharing](infrastructure.md#scraper-ids-and-sharing)). | No | Deploy |
| `fork_scraper` | Copies a Scraper the user may run into their own prefix as a private Scraper, as `scwrap fork` does, through [`POST /deployments`](deployment-service.md#routes) ([Scraper IDs and sharing](infrastructure.md#scraper-ids-and-sharing)). | No | Deploy |
| `rollback_scraper` | Reinstalls a replaced Release, the latest or the latest with a `revision` ([Rolling back](deployment-service.md#rolling-back)). | No | Deploy |
| `list_deployments` | Returns what [`GET /deployments?include=deployed,runs`](deployment-service.md#routes) does: the generation, the installed Releases with when and by whom each was deployed, the pending deployment and the active Runs. | Yes | Deploy |
| `get_deployment` | Returns what [`GET /deployments/<deploymentId>`](deployment-service.md#routes) does, as `scwrap deployments get` prints it: one deployment's status. | Yes | Deploy |
| `list_connections` | Returns what [`GET /connections`](deployment-service.md#routes) does: the connections the token's Releases can use, each with whether it holds a key (`keySet`) and since when (`keySetAt`), never the key. | Yes | Deploy |
| `create_connection` | Adds or replaces a connection through [`POST /connections/requests`](deployment-service.md#routes): answers a link where a person enters the key, so the key never passes through the agent ([Connecting through a link](credentials.md#connecting-through-a-link)). | No | Deploy |
| `get_connection_request` | Returns what [`GET /connections/requests/<requestId>`](deployment-service.md#routes) does: whether the key was entered, and once it was, the connection with `keySet` and `keySetAt`. | Yes | Deploy |
| `remove_connection` | Removes a connection and its key, as `scwrap disconnect` does. | No | Deploy |
| `deployment_history` | Returns what [`GET /deployments/history`](deployment-service.md#routes) does, as `scwrap deployments history` prints it: the retained platforms and Releases a rollback chooses from. | Yes | Deploy |
| `list_users` | Returns what [`GET /users`](deployment-service.md#routes) does: who the token is, and the users with their token names, never the tokens. A user who is not an admin sees only themselves. | Yes | Users |
| `add_user` | Adds a user through [`POST /users`](deployment-service.md#routes), for admins only, and answers a link that shows their first token, `<name>/default`, valid for 24 hours and usable once. | No | Users |
| `create_token` | Makes another token for the user through [`POST /tokens`](deployment-service.md#routes), named `<user>/<name>`, and answers a link that shows it, valid for 24 hours and usable once. | No | Users |
| `revoke_token` | Revokes one of the user's tokens through [`DELETE /tokens/<user>/<name>`](deployment-service.md#routes). | No | Users |

### A typical session

1. `list_scrapers` to see what is installed.
2. `get_scraper` with a `scraperId` to learn the input the Scraper takes.
3. `run_scraper` with the input. The answer holds the result record and the first page of items.
4. `get_run_items` with the `resultId` and the `nextCursor` of the previous answer, until `nextCursor` is `null`.

A result of up to 100 items and 64 KiB is complete after step 3. An agent that already knows the input can start there.

### run_scraper

| Parameter | Meaning |
| --- | --- |
| `scraperId` | The Scraper's ID. |
| `input` | The JSON input. |
| `limit` | Optional. The most items in the first page, 1 to 100. Defaults to 100. |
| `idempotencyKey` | Optional. Makes the call safe to retry, as the HTTP [`Idempotency-Key`](http-api.md#idempotency-key) does. |

The Run continues on the instance whether or not the call stays connected. The call waits up to 20 seconds. A Run that ends by then returns the first [page](#pages) of the result:

```json
{
  "items": [{ "…": "…" }],
  "nextCursor": "100",
  "result": { "resultId": "…", "status": "completed", "count": 380, "…": "…" }
}
```

A failed Run answers the same way, with `status: "failed"` in the record and the items checked before the failure. A longer Run returns its `running` record with no items and `nextCursor: null`: keep `result.resultId`, call `get_run` until `status` is `completed` or `failed`, then read the items with `get_run_items`.

**Which Release ran.** The call runs the installed Release, and the record's `digest` and `revision` name it.

**Input that does not match.** The input is checked against the Definition before anything runs. A mismatch fails with status 400, the reason and the Scraper's input JSON Schema under `inputSchema`, so the agent can correct the input without calling `get_scraper`. No Run is stored.

**Retrying with an `idempotencyKey`.** A repeat call with the same key and input within 24 hours returns the original Run, waiting and paging as the first call did, instead of starting another. The same key with another input fails with status 422; a key whose Run is still being handed to its owner fails with status 409, and the agent calls again with the same key. A key belongs to one token and one Scraper.

> [!WARNING]
> There are no automatic retries. If the answer to a call without an `idempotencyKey` is lost, the Scraper may already have run. Do not call `run_scraper` again for the same purpose without checking.

### list_runs

| Parameter | Meaning |
| --- | --- |
| `scraperId` | The Scraper's ID. |
| `cursor` | Optional. The `nextCursor` of the previous page. |
| `limit` | Optional. The most Runs in the page, 1 to 50. Defaults to 50. |

Returns `{ runs, nextCursor }`: the result records with status, `count`, `startedAt` and `endedAt`, newest first. `nextCursor` is `null` on the last page. Results are deleted when the instance's retention runs out, 30 days after they were written by default; the tool's description states the instance's value ([Exporting results](http-api.md#exporting-results)).

### get_scraper_source

| Parameter | Meaning |
| --- | --- |
| `scraperId` | The Scraper's ID. |
| `digest` | Optional. The Release to read, from the answer's `releases`, from `deployment_history`, or from a result record's `digest`. Without it, the installed Release, or the newest kept one of a removed Scraper. |

Returns the `files` and `entry` exactly as the build that deployed the Release received them, with the Release's identity, who deployed it and `releases`, every Release of the Scraper whose source the instance keeps, newest first. To fix a Scraper, read its source, change the files and pass them to `check_scraper`, then `deploy_build`. A Release deployed before the instance kept sources fails with `source_not_found` (404) until it is deployed again ([`GET /scrapers/<id>/source`](http-api.md#get-scrapers-lt-id-gt-source)).

The tool reaches the same Scrapers as `get_scraper`: a private Scraper of another user answers as unknown.

### get_run_items

| Parameter | Meaning |
| --- | --- |
| `resultId` | The result to read. |
| `cursor` | Optional. The `nextCursor` of the previous page. Without it, or with `null`, the first page is returned. |
| `limit` | Optional. The most items in the page, 1 to 100. Defaults to 100. |

Returns one [page](#pages), `{ items, nextCursor, result }`, of a `completed` or `failed` result. A `running` result answers with an error that names the HTTP location of its item stream, [`GET /results/<resultId>/items`](http-api.md#get-results-lt-resultid-gt-items).

### Pages

`run_scraper` and `get_run_items` answer with the same shape.

| Field | Meaning |
| --- | --- |
| `items` | The items of this page, in the order the Scraper produced them. |
| `nextCursor` | The `cursor` for the next page, or `null` when this page is the last. |
| `result` | The result record. Its `count` is the number of items in the whole result. |

A page holds at most **100 items and 64 KiB**, whichever is reached first, and always at least one item: an item larger than 64 KiB is a page of its own. No item is skipped or cut.

A cursor is the number of items before the page, as a string. A stored result never changes, so a cursor stays valid, and reading a page twice returns the same items.

### Deploy tools

Each tool calls the instance's deployment route in process and answers its body, so the answers, the checks and the guarantees are the same as for the CLI. `remove_scraper` and `rollback_scraper` read the generation and send the command to `POST /deployments`. The build tools call [`/builds`](deployment-service.md#builds) and answer its build status:

| Parameter | Meaning |
| --- | --- |
| `files` | The source, by relative `.ts` path: the Release file, whose default export is `Deployment.worker({ ... })`, and every local file it imports by relative path. Up to 100 files and 1 MiB. |
| `entry` | The Release file. Optional for one file; needed for several. |
| `force` | `deploy_scraper`, `deploy_build`, `deploy_batch`, `remove_scraper` and `rollback_scraper`. `true` stops the instance's active Runs first ([Forcing a deploy](deployment-service.md#forcing-a-deploy)). |
| `scraperId` | `remove_scraper`, `rollback_scraper`, `share_scraper` and `fork_scraper`. The Scraper, `<owner>/<name>`, such as `scwrap/earthquakes`. |
| `owner` | `deploy_scraper`, `deploy_build`, `deploy_batch` and `remove_connection`. Optional. In the deploy tools, the user whose prefix the Release goes under; the token's own user unless given. `scwrap` deploys an instance Scraper, which needs an admin; another user's prefix needs that Scraper shared as `edit`. In `remove_connection`, another user's connection, for an admin. |
| `sharing` | `share_scraper` only. `private`, `run` or `edit`. |
| `name`, `user` | `add_user`, `create_token` and `revoke_token`. The user or token name. `add_user` also takes `admin: true`. `create_token` and `revoke_token` take `user` for an admin acting on someone else. |
| `revision` | `rollback_scraper` only. Optional. The revision to reinstall. |
| `provider`, `name` | `create_connection` and `remove_connection`. The connection; `create_connection` takes `default`, then `default-2`, … without a name. |
| `settings` | `create_connection` only. Optional. The provider's values besides the key, as `--set` takes them: `url` for a self-hosted Firecrawl, `account` for `workers-ai`, `groups`, `hostname` or `port` for `apify-proxy`. A `key` is refused. |
| `shared` | `create_connection` only. Optional. Shares the connection with every user; needs an admin. Shared Scrapers use only shared connections. |
| `limit` | `list_builds` only. Optional. How many builds, 1 to 100; 20 unless given. |
| `deploymentId` | `remove_scraper`, `rollback_scraper`, `share_scraper` and `fork_scraper`. Optional. A repeated call with the same ID returns that deployment instead of sending the command again. Without it the tool derives one from the Scraper and the current generation, so a repeat after the command took effect is a new command. |

A build waits up to 20 seconds. A warm build takes about 10 seconds and a cold one up to a minute, so a cold build answers `running`. While its `status` is `running`, or a `deployment` is `pending`, call `get_build` with its `buildId`: a running deploying build deploys on the first `get_build` that sees it pass. A `failed` build carries the TypeScript diagnostics in `diagnostics`. `get_build_log` shows which step a running build is on and where a broken one stopped, and `list_builds` lists recent builds with their status. An error with code `unavailable` means the build service failed, not the source; submit the same files again to start a new build. A deployment answers `active` once the release Worker serves it, so the Scraper runs right away; an error with code `not_served_yet` means it is installed but not served yet, so call `get_build` again after a few seconds. Calling `deploy_scraper` again with the same files returns the same build and deploys it once. To deploy exactly what was checked, call `deploy_build` with the `buildId` of the passed `check_scraper` build.

## Errors

A tool that fails answers with an MCP error result, `isError: true`, whose content is `{ "_tag": "McpFailure", "code", "reason", "status" }`. `code` and `status` are those of the [HTTP API](http-api.md#errors), plus `result_running` (409) from `get_run_items` on a `running` result, which also carries `location`. `reason` is the message. An input that does not match also carries the Scraper's `inputSchema`.

A deploy tool's `status` and `code` are those of the route it called ([Errors](deployment-service.md#errors)), such as `not_found` (404) for removing a Scraper that is not installed, and `reason` is that route's `error`. When the instance itself fails, `code` is `unavailable` (503) or `instance_failure` (502).

A request that never reaches a tool, such as one without a valid token, answers with the HTTP [error body](http-api.md#errors).

## What MCP cannot do

- Cancel a Run.
- Upgrade or roll back the platform, set secrets, replace the users table or clear the old bare IDs: use the [`scwrap` CLI](../deploy/cli.md) with an admin's token.

A user who is not an admin sees in the run tools only their own Scrapers, the `scwrap/` ones and those shared as `run` or `edit`: `list_scrapers` lists only them, and every run tool answers any other Scraper, or a result of one, as unknown. In the deploy tools they check any source but deploy, remove and roll back only their own Scrapers and those shared as `edit`; another Scraper's deploy fails with status 403.

## Keeping MCP in step with the HTTP API

The tests read the routes tables of the [HTTP API](http-api.md#routes) and the [deployment service](deployment-service.md#routes) and the tool table on this page. A documented route that names no tool, or is not explicitly HTTP-only, fails them, and so does a served tool that this page does not list or lists with another read-only flag. The tool descriptions and schemas an MCP client sees come from the instance itself, so a client that discovers tools from `tools/list` needs no change when they change.

## How it is built

The controller Worker, which owns the hostname, serves `/mcp`. It checks the bearer against the admin token and the users table. Every token gets the deploy and user tools, which call the controller's deployment, build, user and token routes in process. The controller adds the run tools it lists from the release Worker, and forwards each run tool call there with the caller's own bearer, so the release Worker checks that token as it checks any run call.

The release Worker never holds a token, only digests, nor the Cloudflare token, and it has no binding to the controller. Neither server has a catalog or state of its own, so MCP and HTTP cannot disagree.

Authentication is checked on every request, and cross-origin browser requests are rejected.

A `2025-11-25` session keeps no state on the instance. Its `Mcp-Session-Id` holds the client's `initialize` parameters, and each request replays them into a fresh server before it is answered, so any Worker isolate can answer any request of the session. With no stored session, `GET /mcp` and `DELETE /mcp` answer 405: the server sends no notifications outside a request's own answer, a session cannot be ended and its ID never expires, and every request still needs a valid token.

## Source

- [controller-mcp.ts](../../packages/platform-cloudflare/src/controller-mcp.ts): `/mcp` on the controller Worker, the deploy tools and the forwarding of the run tools
- [instance-mcp.ts](../../packages/platform-cloudflare/src/instance-mcp.ts): the run tools on the release Worker and the transport both share
- [instance-mcp.test.ts](../../packages/platform-cloudflare/test/instance-mcp.test.ts), [build-route.test.ts](../../packages/platform-cloudflare/test/build-route.test.ts)
