# Apify Proxy provider

`@scwrap/platform-apify` provides proxy routes through [Apify Proxy](https://docs.apify.com/platform/proxy), in a Cloudflare Worker and in Node.

| Export | Import from | Provides | Source |
| --- | --- | --- | --- |
| `apifyProxy` | `@scwrap/platform-apify` | `ProxiedHttpClient` from `@scwrap/domain` for Workers: each `route` call returns an `HttpClient` over `cloudflare:sockets` `connect()`, HTTP/1.1, tunnelling HTTPS with `CONNECT` and `startTls`. | [worker.ts](src/worker.ts), [socket-http.ts](src/socket-http.ts) |
| `socketHttpClient(connect, proxy)` | `@scwrap/platform-apify` | The forward-proxy `HttpClient` over any TCP `connect`, with the `Connect`, `ForwardProxy` and `TcpSocket` types. | [socket-http.ts](src/socket-http.ts) |
| `apifyProxy` | `@scwrap/platform-apify/node` | `ProxiedHttpClient` for Node: each `route` call returns a Node `HttpClient` whose requests leave through the proxy. | [node.ts](src/node.ts) |

Both versions of `apifyProxy` cover every country and read `APIFY_PROXY_PASSWORD` (required), `SCWRAP_PROXY_GROUPS`, `SCWRAP_RUN_ID` (the Run's proxy session), `ACTOR_RUN_ID` (the shared session, default `local`), `APIFY_PROXY_HOSTNAME` and `APIFY_PROXY_PORT` ([proxy.ts](src/proxy.ts)). The password is a proxy credential, never an Apify management token. The Worker version loads `cloudflare:sockets` only when a route opens, so Node can import it.

A Worker release passes `apifyProxy` from the root entry as its `services`; a Node release's node entry passes the one from `/node`.

The reference is [Apify Proxy](../../docs/providers/apify-proxy.md).

## Tests

```sh
pnpm --filter @scwrap/platform-apify test
```

[proxy.test.ts](test/proxy.test.ts) sends requests through a local forward proxy and checks the credentials, country and session for both versions, and an HTTPS tunnel through `CONNECT` for the socket client.
