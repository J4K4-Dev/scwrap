---
title: Apify Proxy
description: "@scwrap/platform-apify provides proxy routes through Apify Proxy: apifyProxy for HTTP clients and scopedBrowserLayer for browsers."
---

`@scwrap/platform-apify` is the provider behind proxy routes. It turns a Scraper's `ProxyRoute` into an [Apify Proxy](https://docs.apify.com/platform/proxy) connection.

| Export | Provides | For |
| --- | --- | --- |
| `apifyProxy` | `ProxiedHttpClient` | HTTP Implementations that ask for a [proxy route](../domain/proxied-http-client.md). |
| `scopedBrowserLayer(connect)` | `Browser` | Browser Implementations. A `proxyRoute` in `Browser.open` goes through Apify Proxy. |

Both run in Node. Neither works in a Cloudflare Worker.

## Configuration

Both exports read the same settings from the environment.

| Variable | Default | Meaning |
| --- | --- | --- |
| `APIFY_PROXY_PASSWORD` | Required | The proxy password of the Apify account. |
| `SCWRAP_PROXY_GROUPS` | None | Proxy groups, joined with `+`, for example `RESIDENTIAL`. |
| `SCWRAP_RUN_ID` | None | Names the session of one Run. The instance's Runner sets it to the Run's result ID. |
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
| `"run"`, the default | `SCWRAP_RUN_ID`, so each Run of the instance has its own address | Runs should not look like one visitor, or one Run's block should not affect another. |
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

`apifyProxy` is a Layer for `ProxiedHttpClient`, covering every country. Each `route` call returns a Node HTTP client whose requests go through the proxy.

**Example** (Providing a proxy to an Implementation)

```ts
import { apifyProxy } from "@scwrap/platform-apify";

Scraper.run(Quotes, { maxPages: 1 }).pipe(
  Stream.runCollect,
  Effect.provide(QuotesProxiedLive.pipe(Layer.provide(apifyProxy)))
);
```

If the settings are missing, `route` dies instead of returning a client. A Scraper never silently runs without the proxy it asked for.

A Worker release cannot run `apifyProxy` ([known gaps](../instance/known-gaps.md)), so only Node releases use it: their node entry passes it as `services` ([Releases](../deploy/releases.md#deployment-runner)).

## scopedBrowserLayer

`scopedBrowserLayer(connect)` builds a `Browser` from a Playwright connection. [Providing a Browser](../browser/providing-a-browser.md) describes it in full.

Its proxy behaviour:

- A context opened **without** a `proxyRoute` uses no proxy. The settings are not read.
- A context opened **with** a `proxyRoute` gets Playwright proxy settings for that route. If the settings are missing, `open` fails with a `PlaywrightError`.

The proxy belongs to the browser context. The connection to the browser itself, local or over CDP, is not proxied.

In the Runner, a node entry uses `cdpBrowserLayer`, which is `scopedBrowserLayer` over the Run's CDP session, so a context opened with `{ country: "FR" }` goes out through Apify Proxy. The settings reach the Runner through `RUNNER_ENV`.

## Source

- [proxy.ts](../../packages/platform-apify/src/proxy.ts): the settings and `apifyProxy`
- [browser.ts](../../packages/platform-apify/src/browser.ts): `scopedBrowserLayer`
- [proxy.test.ts](../../packages/platform-apify/test/proxy.test.ts), [browser.test.ts](../../packages/platform-apify/test/browser.test.ts)
