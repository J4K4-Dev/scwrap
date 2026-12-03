# Apify Proxy provider

`@scwrap/platform-apify` provides proxy routes through [Apify Proxy](https://docs.apify.com/platform/proxy), in a Cloudflare Worker and in Node.

| Export | Import from | Provides | Source |
| --- | --- | --- | --- |
| `apifyProxy` | `@scwrap/platform-apify` | `ProxiedHttpClient` from `@scwrap/domain` for Worker releases: each request goes to the instance's front desk through `InstanceCredentials`, which holds the proxy settings and checks the Scraper's grant. | [worker.ts](src/worker.ts) |
| `apifyProxyEndpoint(route)` | `@scwrap/platform-apify` | The proxy server, username and password for a route, from the settings below. | [proxy.ts](src/proxy.ts) |
| `apifyProxy` | `@scwrap/platform-apify/node` | `ProxiedHttpClient` for Node: each `route` call returns a Node `HttpClient` whose requests leave through the proxy. | [node.ts](src/node.ts) |

Both versions of `apifyProxy` cover every country. The Node version and the front desk read `APIFY_PROXY_PASSWORD` (required), `SCWRAP_PROXY_GROUPS`, `SCWRAP_RUN_ID` (the Run's proxy session), `ACTOR_RUN_ID` (the shared session, default `local`), `APIFY_PROXY_HOSTNAME` and `APIFY_PROXY_PORT` ([proxy.ts](src/proxy.ts)). The password is a proxy credential, never an Apify management token.

A Worker release passes `apifyProxy` from the root entry as its `services`; scripts and tests in Node provide the one from `/node`.

The reference is [Apify Proxy](https://scwrap.dev/providers/apify-proxy).

## Tests

```sh
pnpm --filter @scwrap/platform-apify test
```

[proxy.test.ts](test/proxy.test.ts) sends Node requests through a local forward proxy and checks the credentials, country and session, and checks that the Worker version sends every request, HTTPS included, to the front desk with its route.
