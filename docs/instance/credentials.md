---
title: Credentials
description: The instance's front desk holds each provider's key as a connection and hands Releases capabilities instead of values, resolving the connection on every call.
---

An instance's vendor keys sit with one platform service, the front desk: the `Credentials` entrypoint of the release Worker. A Release never gets a key. It gets a capability, such as sending a request through a proxy, and the front desk looks up on every call which [connection](#connections) holds the key.

It serves these providers to Worker releases. The managed page, search, extraction and Residential Layers come from `@scwrap/domain` unless noted.

| Provider | Layer |
| --- | --- |
| `apify-proxy` | `apifyProxy()` from `@scwrap/platform-apify` |
| `browser-use` | `browserUse()` from `@scwrap/browser` |
| `browser-run` | `browserRun()` from `@scwrap/browser` |
| `workers-ai` | `AiGateway.layerConfig()` from `@scwrap/ai-cloudflare` |
| `firecrawl` | `firecrawl()` and `firecrawlExtraction({ prompt })` from `@scwrap/firecrawl`, Firecrawl Cloud or a self-hosted server with the requested features |
| `surfsky` | `scrapeRender("surfsky")` and `surfsky()` from `@scwrap/browser/surfsky` share one connection |
| `scraperapi` | `scrapeFetch("scraperapi")`, `scrapeRender("scraperapi")`, `scraperApiWebSearch()`, `scraperApiExtraction()` |
| `oxylabs-residential` | `oxylabsResidential()` |
| `oxylabs-browser` | `oxylabsBrowser()` from `@scwrap/browser/oxylabs-browser` |
| `oxylabs-scraper` | `scrapeFetch("oxylabs-scraper")` for static HTML through Web Scraper API (Classic) |
| `oxylabs-web` | `scrapeFetch("oxylabs-web")`, `scrapeRender("oxylabs-web")`, `oxylabsWebSearch()`, `oxylabsExtraction()` |

## How a Run reaches it

1. The Run owner creates a `Credentials` stub for the Run with `ctx.exports.Credentials({ props: { scraperId, runId, tokenName, deployedBy } })`. A Release cannot choose or change the props.
2. The sandbox provides each provider's `Connection` service from `@scwrap/domain` over that stub.
3. `apifyProxy()` sends each request to the stub's `proxyFetch(connection, request, route)` with the connection's name and the Scraper's `ProxyRoute`.
4. The front desk [resolves the connection](#connections), builds the Apify Proxy username from the route and the Run's session ([Apify Proxy](../providers/apify-proxy.md#how-a-route-becomes-a-proxy)), and passes the request and the proxy address to the proxy relay.
5. The site's response streams back to the Release. A refusal or a relay failure fails the request with an `HttpClientError`, so the Scraper's declared error union does not change.

The other providers work the same way:

- **`browser-use`**: `browserOpen("browser-use", connection, options)` creates a Browser Use session with the connection's key, the page's country and the timeout, records it with the Run owner, and returns a session stub whose `fetch` answers with the CDP WebSocket. Closing the page stops the session with the same connection ([Browser Use sessions end with their Run](#browser-use-sessions-end-with-their-run)).
- **`browser-run`**: the session stub's `fetch` goes to the release Worker's `BROWSER` binding. Its connection holds no key; it only says who may use it.
- **`workers-ai`**: `aiFetch(connection, request)` refuses any URL outside `https://api.cloudflare.com/client/v4/accounts/<account>/ai/`, puts the connection's `account` in the URL and its token in `Authorization`, and sends it. A refusal is an `AiError`.
- **`firecrawl`**: `firecrawlFetch(connection, request)` refuses anything but `POST /v2/scrape` and `POST /v2/map`, and sends it to the connection's `url`, or `https://api.firecrawl.dev` without one, with its key. A refusal is a transport failure, which `@scwrap/firecrawl` reports as `UpstreamDown`.

A browser refusal fails the open with `BrowserError`. The Release never sees a key or the CDP URL.

### Browser Use sessions end with their Run

Browser Use bills every minute a session runs, so the Run owner keeps a list of the Browser Use sessions its Run opened, in its Durable Object storage:

1. The front desk records each session with the Run owner, `run-<resultId>`, before it hands the session to the Release. A Run owner whose Run has ended, or that cannot be reached, refuses the record; the front desk then stops the session at once and the open fails with `BrowserError`.
2. A session the Release closes is stopped by the front desk and taken off the list.
3. When the Run ends, however it ends (`completed`, `failed`, `RunTimeout`, stopped or cut off by a [forced deploy](deployment-service.md#forcing-a-deploy), or abandoned after its owner was reset), the Run owner stops every session still on the list and checks that each one stopped.
4. A session that does not stop stays on the list. The Run owner tries again from its alarm after 15 seconds, then 30, 60 and so on, at most 10 minutes apart, until the session stops or its Browser Use timeout has passed. Each attempt is a `RunOwner.stopBrowserSessions` span with `scwrap.browser_sessions.stopped` and `scwrap.browser_sessions.left`.

So a Release stuck in synchronous code, or one whose finalizers never run, does not keep its Browser Use session after the Run. `browser-run` sessions are not on the list: Browser Run ends an idle browser by itself.

## Each Release in its own sandbox

Every Worker release runs in its own [Dynamic Worker](https://developers.cloudflare.com/workers/runtime-apis/bindings/worker-loader/), not in the release Worker. The controller leaves its code out of the release Worker's modules, so the platform never imports it.

- **Its env** is empty. No platform secret or binding enters it.
- **Each Run** reaches it through one call, `run(input, options)`. The options hold the Run's result ID, its Scraper's own [settings](#settings), a front desk stub bound to that Scraper and that Run, and, while the instance exports traces, `traces`, a stub of the front desk's `Traces` entrypoint, with its protocol ([Tracing](tracing.md#spans-from-a-release-s-sandbox)). The Release reads the settings and `SCWRAP_RUN_ID` through `Config`. It cannot pose as another Scraper or Run, because the release Worker sets each stub's identity and the Release cannot change it.
- **Its outbound requests** go through the release Worker's `Egress` entrypoint, its `globalOutbound`. A raw TCP socket from `cloudflare:sockets` opens and is closed at once, without reaching any host.
- **It is loaded once and reused** by the Runs of the same Release, as `<scraper>@<digest>@<sandbox digest>@<sdk digest>`, from `releases/<digest>.mjs` and the platform's `scwrap-sdk.mjs` in the bucket, each checked against its SHA-256 digest. A failed bucket read is tried twice more, 100 and 200 milliseconds later; a missing or altered artifact is not. A new digest of the Release, of the platform's sandbox code or of `scwrap-sdk.mjs` loads a new sandbox. The controller writes `sdk/<digest>.mjs` for the active platform on every deploy. The `LOADER` binding loads it ([Bindings](infrastructure.md#bindings)). Runs of one Release can share one isolate at the same time, with its memory and its state at module level; Runs of different Releases never do.
- **Input and output checks** run inside the sandbox, against the Release's own Definition. The release Worker asks it whether an input is valid before starting a Run, and MCP asks it for the Definition's JSON Schemas. The sandbox checks every item against the output schema before sending it; the Run owner checks only that each item is JSON of at most 1 MiB.

The controller refuses an artifact a `scwrap` CLI before 0.4.0 built ([Versions an instance accepts](../deploy/how-releases-are-built.md#versions-an-instance-accepts)).

## Connections

A connection is one provider's key on the instance, with a `name` (`default`, then `default-2`, …) and an `owner`, the token that stored it. Every Scraper on the instance can use every connection. The key is a release Worker secret and never leaves the front desk.

```sh
scwrap connect browser-use                 # key at a prompt, or piped
scwrap connect apify-proxy --set groups=RESIDENTIAL
scwrap connect firecrawl --name self --set url=https://firecrawl.example
scwrap connect workers-ai --set account=0123abcd
scwrap connect surfsky --name eu --set url="$SURFSKY_API_BASE_URL"
scwrap connect scraperapi
scwrap connect oxylabs-residential --set username="$PROXY_USER"
scwrap connect oxylabs-browser --set username="$BROWSER_USER"
scwrap connect oxylabs-scraper --set username="$SCRAPER_USER"
scwrap connect oxylabs-web
scwrap connections                         # the instance's connections, and whether each holds a key
scwrap disconnect browser-use --name eu
```

Enter the key or password at the prompt or pipe it to standard input. Only non-secret settings go in `--set` or the link request's `settings`. For these five connections, setup checks the settings without contacting the provider. The first call tests the credentials.

| Provider | Required settings | Enter privately |
| --- | --- | --- |
| `surfsky` | `url`: copy the [dashboard](https://app.surfsky.io) API origin for Germany, the US or your dedicated host. Use HTTPS under `*.surfsky.io` without credentials, port, path, query or fragment. | Surfsky API token for both scrape and browser sessions |
| `scraperapi` | None | ScraperAPI key |
| `oxylabs-residential` | `username`: proxy user without `customer-` | Residential proxy password |
| `oxylabs-browser` | `username`: full Agent Browser username including its suffix | Agent Browser password |
| `oxylabs-scraper` | `username`: Web Scraper API (Classic) user, distinct from your dashboard login | Web Scraper API password |
| `oxylabs-web` | None | Web API key without `Bearer ` |

A Layer asks for a connection by name, `"default"` unless given:

```ts
services: Layer.mergeAll(browserUse({ connection: "eu" }), apifyProxy()),
```

On every call, the front desk looks up the instance's connection with that provider and name, so a connection added, replaced or removed applies to the next call, without a redeploy. A call for a name the instance does not have is refused with `Scraper <id> asks for the <provider> connection "<name>", which the instance does not have …`, as a transport failure of that request. Each call's span names the connection, `<provider>/<name>`, and the token that started the Run ([Tracing](tracing.md)), so usage of a paid provider stays traceable per token.

Run `scwrap connections pull` to write `scwrap-connections.d.ts` with the instance's current connection names. Include it in your TypeScript project to check names locally. Outside an instance, `Connection.local` provides every connection from the environment for scripts and tests ([Testing](../domain/testing.md)).

### Connecting through a link

An agent with the [MCP server's deploy tools](mcp.md#deploy-tools) adds a connection without seeing its key. `create_connection` takes the provider, name and settings, and answers a link to a form the instance serves:

```json
{ "requestId": "…", "status": "pending", "url": "https://scwrap.j4k4.dev/connect/…", "expiresAt": 1765100000000 }
```

The person who holds the key opens the link and enters it there. The form runs the same checks as `scwrap connect` and stores the key, recording the token that asked; the agent polls `get_connection_request` until `status` is `connected`. A link works once and for 30 minutes. Asking again for an existing name replaces that connection once the key is entered.

## Settings

A setting the front desk does not cover, such as the site's own API key or an AI Gateway name, goes in the instance's `SCRAPER_SETTINGS` secret: a JSON object from Scraper IDs to objects of strings. Use the exact ID from `GET /scrapers`: the full path for a Collection Worker or the plain name for a standalone Release.

```json
{
  "cbf-bid-publications": {
    "CLOUDFLARE_ACCOUNT_ID": "0123abcd",
    "SCWRAP_CAPTCHA_GATEWAY_ID": "scwrap-captcha"
  },
  "examples/news/hn-top": { "HN_SERVICE_TOKEN": "…" }
}
```

Each Run gets its own Scraper's entry plus `SCWRAP_RUN_ID` as `Config`, and nothing of another Scraper's entry. A Scraper missing from the table gets no settings. A value that is not such an object fails every Run, without naming the value. Set it with [`scwrap secrets set SCRAPER_SETTINGS`](../deploy/cli.md#scwrap-secrets-set), which needs an admin, and store the same value under `SCWRAP_INSTANCE_SCRAPER_SETTINGS` so a [fresh install](infrastructure.md#testing-a-fresh-install) of the stage gets it.

An instance installed before `SCRAPER_SETTINGS` existed may still have `RELEASE_ENV`. Until `SCRAPER_SETTINGS` is set, every Run gets `RELEASE_ENV` without the provider keys in it, and the front desk falls back to those keys for a provider's `default` connection until it has one. Once both are moved, delete it with [`DELETE /secrets/RELEASE_ENV`](deployment-service.md#routes).

## The proxy relay

A Worker cannot speak TLS with a site through a `CONNECT` tunnel: `startTls` sends no SNI ([workerd #6903](https://github.com/cloudflare/workerd/issues/6903)). So the front desk sends proxied requests through the proxy relay, the release Worker's `ProxyRelay` Durable Object class with its own Container application.

- The Container runs a small Node HTTP server and no Scraper code. For each request it opens a `CONNECT` tunnel through the proxy and speaks TLS with the site's own name, or sends `http:` requests to the proxy in absolute form.
- Only the front desk reaches it, through the `PROXY_RELAY` binding. It has no route and no public address, and it gets the proxy address with each request, so it holds no credential at rest.
- One relay serves the whole instance, one per platform version: a `basic` Container (1 GiB, 1/4 vCPU) taking up to 64 requests at a time. It stops 10 minutes after its last request.

## Source

- [credentials.ts](../../packages/platform-cloudflare/src/credentials.ts): connection lookup, each Scraper's settings, and every provider's calls
- [connection.ts](../../packages/domain/src/connection.ts): the `Connection` services, `Connection.local` and `Connection.frontDesk`
- [proxy-relay.ts](../../packages/platform-cloudflare/src/proxy-relay.ts): the relay's Node server
- [runtime-entry.ts](../../packages/platform-cloudflare/src/runtime-entry.ts): the `Credentials`, `Traces`, `BrowserSession` and `Egress` entrypoints, the sandbox loader and the `ProxyRelay` class
- [sandbox-entry.ts](../../packages/platform-cloudflare/src/sandbox-entry.ts) and [release-sandbox.ts](../../packages/platform-cloudflare/src/release-sandbox.ts): the code that runs a Release inside its sandbox
- [release-contract.ts](../../packages/platform-cloudflare/src/release-contract.ts): input and schema checks for both kinds of Release
