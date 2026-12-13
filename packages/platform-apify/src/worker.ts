import { Connection, ProxiedHttpClient } from "@scwrap/domain";
import type { ProxyRoute } from "@scwrap/domain";
import { Effect, Layer } from "effect";

export const apifyProxy = <const Name extends string = "default">(
  options: { readonly connection?: Name } = {}
) =>
  Connection.layer("apify-proxy", options.connection, (connection) =>
    Layer.succeed(ProxiedHttpClient, {
      provider: `apify-proxy/${options.connection ?? "default"}`,
      route: (proxyRoute: ProxyRoute) =>
        Effect.succeed(
          Connection.httpClient(
            // oxlint-disable-next-line typescript/promise-function-async -- a connection's fetch is a Promise boundary.
            (request) => connection.fetch(request, proxyRoute),
            {
              "proxy.provider": "apify-proxy",
              "proxy.session": proxyRoute.session ?? "run",
              ...(proxyRoute.country === undefined
                ? undefined
                : { "proxy.country": proxyRoute.country }),
            }
          )
        ),
    })
  );
