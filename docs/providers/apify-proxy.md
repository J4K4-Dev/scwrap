---
title: Apify Proxy
description: "@scwrap/platform-apify provides proxy routes through Apify Proxy: apifyProxy for Worker releases over connect() sockets, and for Node from @scwrap/platform-apify/node."
---

`@scwrap/platform-apify` is the provider behind proxy routes. It turns a Scraper's `ProxyRoute` into an [Apify Proxy](https://docs.apify.com/platform/proxy) connection.

| Export | Import from | Runs in | Provides |
| --- | --- | --- | --- |
| `apifyProxy` | `@scwrap/platform-apify` | A Cloudflare Worker | `ProxiedHttpClient`, over `cloudflare:sockets` |
| `apifyProxy` | `@scwrap/platform-apify/node` | Node | `ProxiedHttpClient`, over Node's HTTP agent |
| `socketHttpClient(connect, proxy)` | `@scwrap/platform-apify` | Anywhere with a TCP `connect` | The `HttpClient` the Worker version is built on |

Both versions of `apifyProxy` cover every country and apply a route the same way.

## Configuration

Both versions of `apifyProxy` read the same settings through Effect's `Config`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `APIFY_PROXY_PASSWORD` | Required | The proxy password of the Apify account. |
| `SCWRAP_PROXY_GROUPS` | None | Proxy groups, joined with `+`, for example `RESIDENTIAL`. |
| `SCWRAP_RUN_ID` | None | Names the session of one Run. An instance sets it to each Run's result ID. |
| `ACTOR_RUN_ID` | `local` | Names the shared session, and every session when `SCWRAP_RUN_ID` is unset. |
| `APIFY_PROXY_HOSTNAME` | `proxy.apify.com` | The proxy host. |
| `APIFY_PROXY_PORT` | `8000` | The proxy port. |

The password is a proxy credential, not an Apify management token. Never give a Scraper a management token.

## How a route becomes a proxy

A route's country is a `CountryCode`, such as `BR` or `FR`; the compiler rejects anything else.

From the route and the settings, the provider builds Apify Proxy's username: the groups, the session and the country.

```text
groups-RESIDENTIAL,session-<run id>,country-FR
```

Requests with the same session leave from the same address. A route's `session` chooses which one it uses:

| `session` | Session | Use it when |
| --- | --- | --- |
| `"run"`, the default | `SCWRAP_RUN_ID`, so each Run that sets it has its own address; `ACTOR_RUN_ID` when it is unset | Runs should not look like one visitor, or one Run's block should not affect another. |
| `"shared"` | `ACTOR_RUN_ID`, the same for every Run | Runs should keep one address, for example to reuse a site's trust in it. |

```ts
ProxiedHttpClient.route({ country: "BR", session: "shared" });
```

It also annotates the current span, so a trace shows where a request went out:

| Span attribute | Value |
| --- | --- |
| `proxy.provider` | `apify-proxy` |
| `proxy.country` | The route's country, when it has one. |
| `proxy.session` | `run` or `shared`. |
| `proxy.groups` | The configured groups, when set. |

## apifyProxy

`apifyProxy` is a Layer for `ProxiedHttpClient`, covering every country. Each `route` call returns an `HttpClient` whose requests go through the proxy.

**Example** (A Worker release for `QuotesProxiedLive` from [Adding a proxy](../getting-started/adding-a-proxy.md))

```ts
import { Deployment } from "@scwrap/deploy";
import { apifyProxy } from "@scwrap/platform-apify";
import { Quotes, QuotesProxiedLive } from "@scwrap/quotes";

export default Deployment.worker({
  implementation: QuotesProxiedLive,
  module: import.meta.url,
  scraper: Quotes,
  services: apifyProxy,
});
```

If the settings are missing, `route` dies instead of returning a client. A Scraper never silently runs without the proxy it asked for. A Worker release on an instance gets them from the release Worker's `RELEASE_ENV` secret ([Bindings](../instance/infrastructure.md#bindings)). Until `startTls` sends SNI, a Worker release like this one reaches only `http:` sites ([In a Worker](#in-a-worker)).

### In a Worker

The Worker version cannot reach `https:` sites yet: `startTls` sends no SNI, so the handshake fails ([Known gaps](../instance/known-gaps.md#capabilities)). Use the Node version for HTTPS sources.

The Worker version speaks HTTP/1.1 over a socket from `connect()` in `cloudflare:sockets`, which it loads only when a route opens, so Node can import the module:

- An `https:` request opens a connection to the proxy, asks for a tunnel with `CONNECT host:port` and the route's credentials, then upgrades the tunnel to TLS with `startTls`, expecting the site's hostname. A proxy that refuses the tunnel fails the request with its HTTP status.
- An `http:` request goes to the proxy in absolute form, with the credentials in `Proxy-Authorization`.

Every request closes its connection when the response has been read.

### In Node

`apifyProxy` from `@scwrap/platform-apify/node` sends requests through Node's HTTP agent with the proxy as `HTTP_PROXY` and `HTTPS_PROXY`. Use it in scripts, and in the node entry of an installed Node release.

```ts
import { apifyProxy } from "@scwrap/platform-apify/node";

Scraper.run(Quotes, { maxPages: 1 }).pipe(
  Stream.runCollect,
  Effect.provide(QuotesProxiedLive.pipe(Layer.provide(apifyProxy)))
);
```

## Source

- [proxy.ts](../../packages/platform-apify/src/proxy.ts): the settings and the route
- [worker.ts](../../packages/platform-apify/src/worker.ts) and [socket-http.ts](../../packages/platform-apify/src/socket-http.ts): the Worker version
- [node.ts](../../packages/platform-apify/src/node.ts): the Node version
- [proxy.test.ts](../../packages/platform-apify/test/proxy.test.ts): both versions against a local proxy, including an HTTPS tunnel
