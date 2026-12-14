---
title: Apify Proxy
description: "@scwrap/platform-apify provides proxy routes through Apify Proxy: apifyProxy for Worker releases through the instance's front desk, and for Node from @scwrap/platform-apify/node."
---

`@scwrap/platform-apify` is the provider behind proxy routes. It turns a Scraper's `ProxyRoute` into an [Apify Proxy](https://docs.apify.com/platform/proxy) connection.

| Export | Import from | Runs in | Provides |
| --- | --- | --- | --- |
| `apifyProxy({ connection? })` | `@scwrap/platform-apify` | A Worker release on an instance | `ProxiedHttpClient`, through the instance's [front desk](../instance/credentials.md) |
| `apifyProxy` | `@scwrap/platform-apify/node` | Node | `ProxiedHttpClient`, over Node's HTTP agent |
| `apifyProxyEndpoint(route)` | `@scwrap/platform-apify` | Anywhere | The proxy server, username and password for a route, read from the settings below; the front desk uses it |

Both versions of `apifyProxy` cover every country and apply a route the same way.

## Configuration

The Node version reads these settings through Effect's `Config`. On an instance the front desk reads them from an `apify-proxy` [connection](../instance/credentials.md#connections) and keeps them away from Worker releases: the password is its key, and `groups`, `hostname` and `port` its settings.

```sh
scwrap connect apify-proxy --set groups=RESIDENTIAL
```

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

**Example** (A Worker release for `QuotesProxiedLive` from [Adding a proxy](../domain/proxied-http-client.md#route-the-whole-implementation))

```ts
import { Deployment } from "@scwrap/deploy";
import { apifyProxy } from "@scwrap/platform-apify";
import { Quotes, QuotesProxiedLive } from "./quotes.ts";

export default Deployment.worker({
  implementation: QuotesProxiedLive,
  module: import.meta.url,
  scraper: Quotes,
  services: apifyProxy(),
});
```

A Scraper never silently runs without the proxy it asked for: a request the proxy cannot carry fails with an `HttpClientError`. On an instance an `apify-proxy` [connection](../instance/credentials.md#connections) must reach the Release.

### Sites that refuse Cloudflare's network

A Worker release's own requests leave from Cloudflare's network, and some sites refuse it whatever headers the request sends. Hacker News's HTML pages answer 419, which `Download` reports as `UpstreamDown`; other sites answer 403 or a challenge page (`Blocked`) or 429 (`RateLimited`). When a site answers so from the instance but not from a browser, route those requests through the proxy: provide the Implementation's `HttpClient` from `ProxiedHttpClient`, and `apifyProxy()` as the release's services.

```ts
import { ProxiedHttpClient } from "@scwrap/domain";
import { apifyProxy } from "@scwrap/platform-apify";

const HnFrontLive = Scraper.layer(HnFront, () =>
  Download.text("https://news.ycombinator.com/").pipe(
    Effect.map(parseStories),
    Effect.provide(ProxiedHttpClient.layerHttpClient({ country: "US" }))
  )
);

export default Deployment.worker({
  implementation: HnFrontLive,
  module: import.meta.url,
  scraper: HnFront,
  services: apifyProxy(),
});
```

### In a Worker

The Worker version holds no proxy settings. Each request goes to the instance's front desk, which resolves the connection, builds the route's username with the Run's own session and hands the request to the proxy relay, a small Node Container. The relay opens the `CONNECT` tunnel and speaks TLS with the site's own name, which a Worker cannot do: `startTls` sends no SNI ([workerd #6903](https://github.com/cloudflare/workerd/issues/6903)). The Release never sees the password or the relay ([Credentials](../instance/credentials.md)).

- The relay reads the whole request body before it sends it, and the site's response streams back. Compressed responses arrive decoded.
- The relay sends HTTP/1.1 over a new connection per request, with `Connection: close`; it replaces a Scraper's own `Connection` header. Like Node's fetch, it adds `Accept-Encoding: gzip, deflate` and `Sec-Fetch-Mode: cors` unless the Scraper sets them, because bot managers such as Akamai refuse HTTP/1.1 requests without them.
- Outside an instance, in a test or a script, every request fails with a transport error that names the Node version. Tests use `FakeSite` or provide `Connection.make` themselves.

### In Node

`apifyProxy` from `@scwrap/platform-apify/node` sends requests through Node's HTTP agent with the proxy as `HTTP_PROXY` and `HTTPS_PROXY`. Use it in scripts and tests that run in Node.

```ts
import { apifyProxy } from "@scwrap/platform-apify/node";

Scraper.run(Quotes, { maxPages: 1 }).pipe(
  Stream.runCollect,
  Effect.provide(QuotesProxiedLive.pipe(Layer.provide(apifyProxy)))
);
```

## Source

- [proxy.ts](../../packages/platform-apify/src/proxy.ts): the settings and the route
- [worker.ts](../../packages/platform-apify/src/worker.ts): the Worker version
- [credentials.ts](../../packages/platform-cloudflare/src/credentials.ts) and [proxy-relay.ts](../../packages/platform-cloudflare/src/proxy-relay.ts): the front desk's proxy capability and the relay
- [node.ts](../../packages/platform-apify/src/node.ts): the Node version
- [proxy.test.ts](../../packages/platform-apify/test/proxy.test.ts): the Node version against a local proxy, and the Worker version against a fake front desk
- [proxy-relay.test.ts](../../packages/platform-cloudflare/test/proxy-relay.test.ts): the relay tunnelling HTTPS to an origin that checks SNI
