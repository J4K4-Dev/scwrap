# @scwrap/client

An Effect-first HTTP client for a private Scwrap instance. Input and item types come directly from the scraper Definition; there is no generated client or second registry. For a single legacy Scraper, import its schema-only module.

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
  return yield* Stream.runCollect(client.scraper(Earthquakes).stream(query));
}).pipe(Effect.provide(FetchHttpClient.layer));
```

`callerToken` and the typed `query` come from your application.

## Select Collection subtrees

Pass a second argument to `createClient` to select a Collection or one of its Folders. Import the same Folder objects used to build the Collection, in order from the root. The client checks each step and does not run the local implementations.

```ts
import { createClient, type Requirements } from "@scwrap/client";
import { shop, current, archive } from "./shop.js";

const client =
  yield *
  createClient(config, {
    now: [shop, current],
    previous: [shop, current, archive],
  });
const numbers = client.previous.numbers;
type Needed = Requirements<typeof numbers>;
```

`previous` is local. Both `client.previous.numbers` and `client.now.archive.numbers` call `shop/current/archive/numbers` and reject results from other paths. `Requirements<typeof client>` combines the open Connections of all selected workers. The instance supplies these Connections. A worker with none has `Requirements` of `never`.

## Operations

- `client.catalog()` reads installed identities and generation.
- `client.scraper(Definition)` names the Scraper by the Definition's tag, its ID on the instance.
- `client.scraper(Definition).stream(input)` runs, then streams the items decoded with the output schema, then fails with the Run's `failure` decoded against the error schema; an undecodable failure becomes `ClientFailure` with the record's `error` string.
- `.start(input)` takes the encoded input, sends it as raw JSON, and returns the `running` result record from the instance's 202 answer. `run(input)` starts the same way, then polls the result record every 2 seconds until it is `completed` or `failed`; a failed Run is a result, not an error.
- `.result(resultId)` reads metadata and checks the result ID and scraper ID.
- `.items(resultId)` checks metadata first, then incrementally decodes NDJSON with the output schema. Terminal streams must contain the recorded count. An interrupted or malformed stream fails even if earlier items were valid.

Output and error decoding services remain in the inferred Effect/Stream requirements. The caller supplies an `effect/http` HttpClient. The codecs' wire values must be JSON. Errors use `ClientFailure`, with HTTP status when available; `stream` also fails with the Definition's declared errors.

## Defaults and boundaries

Items are checked against your Definition and fail on anything it does not accept, including unknown fields. The result record names the build that produced it in `revision`, `digest` and `implementationDigest`. When present, `deploymentId` identifies the deployment that admitted the Run, even if another deployment uses the same code.

Failed runs can expose valid partial items. Successfully reading those items does not mean the scrape succeeded. Running-result reads are snapshots, not live tails; their count can change between metadata and item requests.

Use a trusted HTTPS origin and a user's own token, never an admin's token or Cloudflare credentials. Fetch redirects are disabled. Supply a plain HttpClient without retry or redirect middleware: retrying a start whose answer was lost can execute it twice. Interrupting `run` stops polling, not the Run. `runs({ cursor, limit })` lists a Scraper's result records newest first. This package adds no retries or cancellation. Server-side applications and Workers are the target; do not expose the token to browsers. There is no Promise facade in this initial API.

`@scwrap/client/protocol` exports the neutral `ResultRecord`, `ReleaseIdentity`, `ScraperCatalog` and `RunList` schemas, depending only on Effect. The Worker and MCP share these contracts without making HTTP calls to themselves. Deployment admission constraints and deployment status stay in `@scwrap/deploy/protocol`.
