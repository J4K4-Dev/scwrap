---
title: Calling your Scraper
description: Run a deployed Scraper and read its items with the typed client, with plain HTTPS or through the instance's MCP server.
---

A deployed Scraper has no schedule and no trigger of its own. It runs when someone calls it. Any program or agent with a token whose [user](../instance/infrastructure.md#users) may run it can do that, in three ways. The examples call `christof/quotes`: the `quotes` Scraper deployed by the user `christof`. Use your own user name, or share the Scraper as `run` so other users can call it ([Scraper IDs and sharing](../instance/infrastructure.md#scraper-ids-and-sharing)).

| Way | Use it when |
| --- | --- |
| [Typed client](#with-the-typed-client) | You write TypeScript with Effect and want inputs and items typed by the Definition. |
| [Plain HTTPS](#with-plain-https) | You call from another language or from a shell. |
| [MCP](#with-mcp) | An AI agent runs the Scraper. |

All three do the same thing. A call starts a Run and returns a **result record** with its result ID. The Run continues on the instance whether or not the caller stays; the caller reads the record until it ends, then the items, by result ID.

## With the typed client

`@scwrap/client` takes the Definition and gives you a typed stream of items that fails with the Scraper's own errors. Import the Definition from the Scraper's `./schema` entry point, which carries the contract without the scraping code.

**Example** (Running `quotes` and reading its items)

```ts
import { createClient } from "@scwrap/client";
import { Quotes } from "@scwrap/quotes/schema";
import { Config, Console, Effect, Stream } from "effect";
import { FetchHttpClient } from "effect/http";

const program = Effect.gen(function* callQuotes() {
  const client = yield* createClient({
    instance: yield* Config.String("SCWRAP_INSTANCE_URL"),
    token: yield* Config.Redacted("SCWRAP_INSTANCE_TOKEN"),
  });

  yield* client.scraper(Quotes, { owner: "christof" }).stream({ maxPages: 2 }).pipe(
    Stream.runForEach((quote) => Console.log(quote.author)),
    Effect.catchTag("RateLimited", ({ reason }) => Console.log(reason))
  );
}).pipe(Effect.provide(FetchHttpClient.layer));

await Effect.runPromise(program);
```

`stream` starts the Run, waits for it to end and streams its items. It accepts only a valid encoded `QuotesQuery`, `quote` is a `Quote`, and a failed Run fails the Stream with one of the Definition's errors. `owner` names whose Scraper it is; without it the client calls `scwrap/quotes`, the instance's own. There is no generated client: the types come straight from the Definition.

### Items are checked against your Definition

The client decodes every item with your `Quote` schema and fails on one that does not match, such as an item with a field your Definition does not know. The result record's `revision` and `digest` name the build that produced it.

### Keeping the result ID

`stream` hides the result ID. When you want to keep it, `run` starts the Run and returns its result record; `start` returns as soon as the Run has started. A Run that fails on the instance is still a record, with `status: "failed"`, an `error` string and, for a declared error, its encoded `failure`.

```ts
const result = yield* client.scraper(Quotes, { owner: "christof" }).run({ maxPages: 2 });

if (result.status === "failed") {
  yield* Console.log(result.error);
}
```

The items delivered before the failure are stored, and `items(result.resultId)` reads them. Check `status` before you treat the items as complete.

## With plain HTTPS

Every request carries the token as a bearer token.

**Example** (Running `quotes` with curl)

```sh
curl -sS -X POST "$SCWRAP_INSTANCE_URL/scrapers/christof/quotes/run" \
  -H "Authorization: Bearer $SCWRAP_INSTANCE_TOKEN" \
  -H "content-type: application/json" \
  -d '{"maxPages": 2}'
```

The body is the raw JSON input. The answer, status 202, is the `running` result record. Read it again by result ID until `status` is `completed` or `failed`:

```sh
curl -sS "$SCWRAP_INSTANCE_URL/results/<resultId>" \
  -H "Authorization: Bearer $SCWRAP_INSTANCE_TOKEN"
```

```json
{
  "count": 20,
  "digest": "…",
  "endedAt": 1795100000000,
  "error": null,
  "implementationDigest": "…",
  "input": { "maxPages": 2 },
  "resultId": "…",
  "revision": "v1",
  "scraper": "christof/quotes",
  "startedAt": 1795099990000,
  "status": "completed"
}
```

Then read the items as NDJSON, one quote per line:

```sh
curl -sS "$SCWRAP_INSTANCE_URL/results/<resultId>/items" \
  -H "Authorization: Bearer $SCWRAP_INSTANCE_TOKEN"
```

| Status | Meaning |
| --- | --- |
| 202 | The Run started. The body is its `running` record. |
| 400 | The input does not match the Definition. Nothing ran. |
| 401 | The token is missing or wrong. |

[HTTP API](../instance/http-api.md) lists every route.

## With MCP

The instance serves one MCP server at `/mcp`. Connect it in your agent as a remote MCP server with the header `Authorization: Bearer <token>`. Every token sees the run and deploy tools on the same server, on the Scrapers its user may reach ([Who sees which tools](../instance/mcp.md#who-sees-which-tools)).

An agent then works in a few calls:

1. `list_scrapers` returns the installed Releases and the instance's generation.
2. `get_scraper` with `scraperId: "christof/quotes"` returns the input, output and error JSON Schemas of `quotes`, derived from the Definition.
3. `run_scraper` starts it with a JSON input. A Run that ends within 20 seconds returns the result record with the first page of items; a longer one returns its `running` record, and the agent polls `get_run`.
4. `get_run_items` returns the next page, for a result of more than 100 items or 64 KiB.

[MCP server](../instance/mcp.md) describes each tool and its limits.

## Three things to remember

> [!WARNING]
> **Retry a lost Run only with an idempotency key.** A Run whose response was lost may already have run. Pass `{ idempotencyKey }` to `start`, `run` or `stream` (the `Idempotency-Key` header over HTTP, `idempotencyKey` in MCP) and retry with the same key: the instance returns the original Run for 24 hours. Without a key, retrying can run the Scraper twice.

- **Results expire.** An instance keeps a Run's record and items for 30 days unless its owner sets another [retention](../instance/http-api.md#exporting-results). `GET /scrapers/<id>/runs`, `client.scraper(D).runs()` and MCP `list_runs` list a Scraper's recent Runs, newest first.
- **An admin's token can do everything.** Whoever holds it can run, deploy and remove every Scraper and change the instance. Give each program and agent its own token with `scwrap tokens create`, and use tokens from servers and agents you trust, never from a browser.

## Next

`quotes` is written, tested, deployed and called. The next two guides grow it without changing its Definition: [Adding a proxy](adding-a-proxy.md) and [Adding a browser](adding-a-browser.md).
