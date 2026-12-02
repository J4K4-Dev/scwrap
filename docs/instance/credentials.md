---
title: Credentials
description: The instance's front desk holds vendor credentials and hands Releases capabilities instead of values, checked against the owner's grants table on every call.
---

An instance's vendor credentials sit with one platform service, the front desk: the `Credentials` entrypoint of the release Worker. A Release never gets a credential. It gets a capability, such as sending a request through a proxy, and the front desk checks on every call that the Release's Scraper holds a grant for it.

Today it hands out four capabilities, all to Worker releases:

- `proxy:apify`, for `apifyProxy` from `@scwrap/platform-apify`
- `browser:browser-use` and `browser:browser-run`, for `browserUse` and `browserRun` from `@scwrap/browser`
- `ai:workers-ai`, for `AiGateway.layerConfig` from `@scwrap/ai-cloudflare`

## How a Run reaches it

1. The Run owner, the Durable Object that executes the Run, creates a `Credentials` stub for the Run with `ctx.exports.Credentials({ props: { scraperId, runId } })`. The props name the Release's own Scraper and the Run's result ID. A Release cannot choose or change them.
2. It provides the stub to the Run as `InstanceCredentials`, from `@scwrap/domain`.
3. `apifyProxy` sends each request to the stub's `proxyFetch(request, route)` with the Scraper's `ProxyRoute`.
4. The front desk refuses the call unless the grants table lists `proxy:apify` for that Scraper. Otherwise it builds the Apify Proxy username from the route and the Run's session, as described in [Apify Proxy](../providers/apify-proxy.md#how-a-route-becomes-a-proxy), and passes the request and the proxy address to the proxy relay.
5. The site's response comes back to the Release. A refusal or a relay failure fails the request with an `HttpClientError`, so the Scraper's declared error union does not change.

A browser works the same way: `browserUse` and `browserRun` call the stub's `browserOpen(provider, options)` when a page opens.

- For `browser-use`, the front desk checks the grant, creates a Browser Use session with the instance's `BROWSER_USE_API_KEY` secret, the page's country and the provider's timeout, records it with the Run's owner, and returns a session stub. Playwright connects through the stub's `fetch`, which the front desk answers with the session's CDP WebSocket. When the page's scope closes, the provider calls the stub's `close()`, and the front desk stops the session, checks that it stopped, and tells the Run owner. The Run owner stops whatever the Release leaves open ([Browser Use sessions end with their Run](#browser-use-sessions-end-with-their-run)).
- For `browser-run`, the front desk checks the grant and returns a session stub whose `fetch` goes to the release Worker's `BROWSER` binding. `@cloudflare/playwright` launches Chromium through it.

A refusal fails the open with `BrowserError`. The Release never sees the Browser Use key or the CDP URL.

Workers AI goes through the stub's `aiFetch(request)`. The front desk checks the grant, refuses any URL outside `https://api.cloudflare.com/client/v4/accounts/{account}/ai/` for the instance's `CLOUDFLARE_ACCOUNT_ID`, replaces the request's `Authorization` header with the instance's `CLOUDFLARE_AI_TOKEN`, and sends it. A refusal fails the request as an `AiError`.

The front desk reads `APIFY_PROXY_PASSWORD`, `APIFY_PROXY_HOSTNAME`, `APIFY_PROXY_PORT` and `SCWRAP_PROXY_GROUPS` from `RELEASE_ENV`, and the Run owner removes those keys from the `Config` every Worker Run gets.

### Browser Use sessions end with their Run

Browser Use bills every minute a session runs, so the Run owner keeps a list of the Browser Use sessions its Run opened, in its Durable Object storage:

1. The front desk records each session with the Run owner, `run-<resultId>`, before it hands the session to the Release. A Run owner whose Run has ended, or that cannot be reached, refuses the record; the front desk then stops the session at once and the open fails with `BrowserError`.
2. A session the Release closes is stopped by the front desk and taken off the list.
3. When the Run ends, however it ends (`completed`, `failed`, `RunTimeout`, stopped or cut off by a [forced deploy](deployment-service.md#forcing-a-deploy), or abandoned after its owner was reset), the Run owner stops every session still on the list and checks that each one stopped.
4. A session that does not stop stays on the list. The Run owner tries again from its alarm after 15 seconds, then 30, 60 and so on, at most 10 minutes apart, until the session stops or its Browser Use timeout has passed. Each attempt is a `RunOwner.stopBrowserSessions` span with `scwrap.browser_sessions.stopped` and `scwrap.browser_sessions.left`.

So a Release stuck in synchronous code, or one whose finalizers never run, does not keep its Browser Use session after the Run. `browser-run` sessions are not on the list: Browser Run ends an idle browser by itself.

## Each Release in its own sandbox

A Worker release deployed with the 0.3.0 deploy protocol or later runs in its own [Dynamic Worker](https://developers.cloudflare.com/workers/runtime-apis/bindings/worker-loader/), not in the release Worker. The controller marks it `isolation: "dynamic-worker"` and leaves its code out of the release Worker's modules, so the platform never imports it.

- **Its env** holds only `CREDENTIALS`, a front desk stub bound to the Release's own Scraper and Run, `CONFIG`: `RELEASE_ENV` without the Apify Proxy settings, `BROWSER_USE_API_KEY` and `CLOUDFLARE_AI_TOKEN`, and, while the instance exports traces, `TRACES`, a stub of the front desk's `Traces` entrypoint, with `TRACES_PROTOCOL` ([Tracing](tracing.md#spans-from-a-releases-sandbox)). No platform secret or binding enters it, and it cannot pose as another Scraper.
- **Its outbound requests** go through the release Worker's `Egress` entrypoint, its `globalOutbound`. A raw TCP socket from `cloudflare:sockets` opens and is closed at once, without reaching any host.
- **Each Run** loads it fresh inside the Run owner's Durable Object, as `<scraper>@<digest>@<runId>`, from `releases/<digest>.mjs` and the platform's `scwrap-sdk.mjs` in the bucket, each checked against its SHA-256 digest. A failed bucket read is tried twice more, 100 and 200 milliseconds later; a missing or altered artifact is not. The controller writes `sdk/<digest>.mjs` for the active platform on every deploy. The `LOADER` binding loads it ([Bindings](infrastructure.md#bindings)).
- **Input and output checks** run inside the sandbox, against the Release's own Definition. The release Worker asks it whether an input is valid before starting a Run, and MCP asks it for the Definition's JSON Schemas. The sandbox checks every item against the output schema before sending it; the Run owner checks only that each item is JSON of at most 1 MiB.

The controller refuses an artifact a `scwrap` CLI before 0.4.0 built ([Versions an instance accepts](../deploy/how-releases-are-built.md#versions-an-instance-accepts)). Worker releases an instance installed before it ran sandboxes keep running in the shared isolate; `scwrap deploy --changed` deploys such a Worker release again, into its own sandbox. `GET /deployments?include=isolation` and `scwrap deployments` show each Release's `isolation`, `"dynamic-worker"` or `"shared"` ([Known gaps](known-gaps.md#security)).

## Grants

The owner keeps the grants table on the instance, not in a Definition or a Release: `SCWRAP_INSTANCE_GRANTS`, a JSON object from Scraper IDs to capabilities.

```sh
SCWRAP_INSTANCE_GRANTS='{"cbf-bid-publications": ["proxy:apify"], "fff-schedule": ["browser:browser-use"]}'
```

Applying the Stack binds it as the release Worker's `GRANTS` ([Bindings](infrastructure.md#bindings)). The Stack refuses an unknown capability and a table that is not such an object. A Scraper missing from the table holds no grants. To revoke a grant, remove it and apply the Stack.

| Capability | Lets a Release |
| --- | --- |
| `proxy:apify` | Send HTTP requests through Apify Proxy with `apifyProxy`. |
| `browser:browser-use` | Open pages in Browser Use sessions with `browserUse` or `browserUseWith`. |
| `browser:browser-run` | Open pages in Cloudflare Browser Run with `browserRun`. |
| `ai:workers-ai` | Ask Workers AI models, such as Clef, through `AiGateway.layerConfig`. |

## The proxy relay

A Worker cannot speak TLS with a site through a `CONNECT` tunnel: `startTls` sends no SNI ([workerd #6903](https://github.com/cloudflare/workerd/issues/6903)). So the front desk sends proxied requests through the proxy relay, the release Worker's `ProxyRelay` Durable Object class with its own Container application.

- The Container runs a small Node HTTP server and no Scraper code. For each request it opens a `CONNECT` tunnel through the proxy and speaks TLS with the site's own name, or sends `http:` requests to the proxy in absolute form.
- Only the front desk reaches it, through the `PROXY_RELAY` binding. It has no route and no public address, and it gets the proxy address with each request, so it holds no credential at rest.
- One relay serves the whole instance, one per platform version: a `basic` Container (1 GiB, 1/4 vCPU) taking up to 64 requests at a time. It stops 10 minutes after its last request.

## Source

- [credentials.ts](../../packages/platform-cloudflare/src/credentials.ts): the grant check and the proxy, browser and AI capabilities
- [proxy-relay.ts](../../packages/platform-cloudflare/src/proxy-relay.ts): the relay's Node server
- [runtime-entry.ts](../../packages/platform-cloudflare/src/runtime-entry.ts): the `Credentials`, `Traces`, `BrowserSession` and `Egress` entrypoints, the sandbox loader and the `ProxyRelay` class
- [sandbox-entry.ts](../../packages/platform-cloudflare/src/sandbox-entry.ts) and [release-sandbox.ts](../../packages/platform-cloudflare/src/release-sandbox.ts): the code that runs a Release inside its sandbox
- [release-contract.ts](../../packages/platform-cloudflare/src/release-contract.ts): input and schema checks for both kinds of Release
- [instance-grants.ts](../../apps/infra/src/instance-grants.ts): how the Stack checks and binds the grants table
