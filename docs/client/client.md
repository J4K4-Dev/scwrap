---
title: The typed client
description: "@scwrap/client runs a Scraper on an instance and reads its items, typed and checked by the Definition."
---

`@scwrap/client` is an Effect client for a Scwrap instance. You give it a Definition, and it gives you a typed stream of items that fails with the Scraper's own errors. There is no generated code and no second registry: the types come from the Definition.

For the [template](../getting-started/installation.md), import `examples` from `./index.ts` and select it inside `Effect.gen`:

```ts
const client = yield* createClient({ instance, token }, { examples: [examples] });
return yield* Stream.runCollect(client.examples.quotes.stream({ maxPages: 2 }));
```

This calls `examples/quotes`. The selection also exposes `client.examples.news["hn-top"]`. For a standalone Release, omit the selection and pass the Definition to `client.scraper`:

```ts
import { createClient } from "@scwrap/client";
import { Earthquakes } from "@scwrap/earthquakes/schema";
import { Effect, Redacted, Stream } from "effect";
import { FetchHttpClient } from "effect/http";

const program = Effect.gen(function* () {
  const client = yield* createClient({
    instance: "https://your-instance.example",
    token: Redacted.make(callerToken),
  });

  return yield* client
    .scraper(Earthquakes)
    .stream({ minMagnitude: "significant", period: "week" })
    .pipe(
      Stream.runCollect,
      Effect.catchTag("RateLimited", () => Effect.succeed([]))
    );
}).pipe(Effect.provide(FetchHttpClient.layer));
```

Import the Definition from the Scraper's `./schema` entry point. It carries the contract without the Implementation.

## createClient

```ts
createClient({ instance, token })
```

| Option | Meaning |
| --- | --- |
| `instance` | The instance's HTTPS origin, without path, credentials, query or fragment. |
| `token` | A [user's](../instance/infrastructure.md#users) token whose user may run the Scrapers it calls, as a `Redacted` value. |

`createClient` returns an Effect. It fails with `ClientFailure` when the URL is not an acceptable origin.

The client needs an `HttpClient`. Provide `FetchHttpClient.layer`, plain, without retry or redirect middleware.

## Operations

| Call | Does |
| --- | --- |
| `client.catalog()` | Reads the installed Release identities and the instance's generation. |
| `client.scraper(Definition)` | Picks the Scraper named by the Definition's tag. The calls below act on it. |
| `client.scraper(Definition).stream(input, { idempotencyKey? })` | Starts a Run, waits for it to end and streams its items; fails with the Scraper's declared error if the Run failed. |
| `client.scraper(Definition).start(input, { idempotencyKey? })` | Starts a Run and returns its `running` result record at once. A repeat with the same `idempotencyKey` returns the original Run's record as stored now. |
| `client.scraper(Definition).run(input, { idempotencyKey? })` | Starts a Run, reads its record every 2 seconds until it ends and returns the final record. |
| `client.scraper(Definition).result(resultId)` | Reads a result record. |
| `client.scraper(Definition).runs({ cursor?, limit? })` | Lists this Scraper's result records, newest first, up to 50 per page, with `nextCursor`. |
| `client.scraper(Definition).items(resultId)` | Streams a result's items, decoded with the Definition's output schema. |

### stream

`stream` runs `run`, then `items`, then fails with the Run's error if it failed. The error is the record's `failure` decoded with your Definition's error schema, so `Effect.catchTag` works on the Scraper's own error classes. A failure that does not decode, such as a defect or a Run abandoned by its owner, fails with `ClientFailure` whose `reason` is the record's `error` string.

The items before a failure arrive first, so a consumer sees the valid prefix and then the error. `stream` does not expose the result ID; use `start` or `run` when you need to keep it.

### start and run

`start` sends the Definition's `Encoded` input unchanged, the same JSON as HTTP and MCP. Fields with decoding defaults are optional. Keep `resultId` to retrieve the [result record](../instance/http-api.md#get-results-lt-resultid-gt) and items later.

`run` starts the Run and polls `result` until `completed` or `failed`. Interrupting the client stops polling. The Run continues on the instance.

Both methods return failed Runs as records. Only the call itself can fail, for example on a network error, invalid token or malformed record.

### result

`result` reads the record for a result ID and checks that it belongs to this Scraper.

A record with `status: "running"` belongs to a Run that is still executing. A Run whose owner died reads as `failed`, with an `error` that says it was abandoned.

### items

`items` checks the record first. Its `revision`, `digest` and `implementationDigest` identify the build.

- Each item must decode against your output schema. Even an unknown field fails the Stream.
- Finished results must yield exactly `count` items. A short or interrupted Stream fails.
- A failed Run can still yield all items checked before failure. Check `status` before treating them as complete.

## Errors

Every operation fails with `ClientFailure`:

```ts
class ClientFailure {
  readonly code?: string;
  readonly reason: string;
  readonly status?: number;
}
```

`status` is the HTTP status when the instance answered. When it answered with the [error body](../instance/http-api.md#errors), `code` is its `code` and `reason` its `error`; otherwise `reason` is `Instance rejected request`. `stream` can also fail with the Scraper's declared errors; see [stream](#stream).

## What the client does not do

- **No retries.** A `start` whose response was lost may already have started a Run. Pass an `idempotencyKey` and retry with the same key: the instance returns the original Run for 24 hours ([Idempotency-Key](../instance/http-api.md#idempotency-key)). Without a key, retrying can run the Scraper twice, and you would not know the first result's ID.
- **No cancellation.** Nothing stops a Run once it started.
- **No long history.** `runs` lists only results younger than the instance's retention, 30 days by default; older ones are deleted. [Export them](../instance/http-api.md#exporting-results) to keep them.
- **No live tail.** `items` on a running result reads what is stored at that moment.
- **No Promise API.** It is Effect-first. Wrap it with `Effect.runPromise` at the edge of your program.

> [!WARNING]
> Never give the client an admin's token: it can also change the instance. Use the client from servers and Workers, never from a browser. Give each caller its own token with `scwrap tokens create` ([Users](../instance/infrastructure.md#users)).

## The protocol

`@scwrap/client/protocol` exports the schemas the client decodes with: `ResultRecord`, `ReleaseIdentity`, `ScraperCatalog`, `ScraperDetails`, `RunList` and `ErrorBody`. It depends only on `effect`. The instance's Worker and MCP server use the same schemas, so all three agree on what a result is.

## Source

- [index.ts](../../packages/client/src/index.ts)
- [protocol.ts](../../packages/client/src/protocol.ts)
- [client.test.ts](../../packages/platform-cloudflare/test/client.test.ts): the client against the instance runtime
