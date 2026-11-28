# Apify Proxy provider

`@scwrap/platform-apify` provides proxy routes through [Apify Proxy](https://docs.apify.com/platform/proxy). It runs in Node, not in a Cloudflare Worker.

| Export | Provides | Source |
| --- | --- | --- |
| `apifyProxy` | `ProxiedHttpClient` from `@scwrap/domain`: each `route` call returns a Node `HttpClient` whose requests leave through the proxy. | [proxy.ts](src/proxy.ts) |
| `scopedBrowserLayer(connect)` | `Browser` from `@scwrap/browser`, over any Playwright connection. A `proxyRoute` in `Browser.open` becomes the context's proxy. | [browser.ts](src/browser.ts) |
| `cdpBrowserLayer(session)` | `scopedBrowserLayer` connected over CDP to a browser session `{ endpoint, headers? }`, as the Runner hands one to a Node release. | [browser.ts](src/browser.ts) |

All read `APIFY_PROXY_PASSWORD` (required), `SCWRAP_PROXY_GROUPS`, `ACTOR_RUN_ID` (the proxy session, default `local`), `APIFY_PROXY_HOSTNAME` and `APIFY_PROXY_PORT`. The password is a proxy credential, never an Apify management token.

A Node release's node entry provides one of them as its `services`: `cdpBrowserLayer` for a browser Scraper that needs a proxy route, `apifyProxy` for an HTTP Scraper that asks for `ProxiedHttpClient`.

The reference is [Apify Proxy](../../docs/providers/apify-proxy.md) and [Providing a Browser](../../docs/browser/providing-a-browser.md).

## Tests

```sh
pnpm --filter @scwrap/platform-apify test
```

[proxy.test.ts](test/proxy.test.ts) sends requests through a local HTTP proxy and checks the credentials, country and session, for an HTTP client and for real Browser navigation. The Browser case launches Google Chrome (`channel: "chrome"`), so it needs Chrome installed. [browser.test.ts](test/browser.test.ts) checks that a Browser scope keeps its result when cleanup fails.
