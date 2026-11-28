import { frontDeskHttpClient, ProxiedHttpClient } from "@scwrap/domain";
import type { ProxyRoute } from "@scwrap/domain";
import { Effect, Layer } from "effect";

const routed = (proxyRoute: ProxyRoute) =>
  frontDeskHttpClient({
    annotations: {
      "proxy.provider": "apify-proxy",
      "proxy.session": proxyRoute.session ?? "run",
      ...(proxyRoute.country === undefined
        ? undefined
        : { "proxy.country": proxyRoute.country }),
    },
    outsideInstance:
      "apifyProxy for Workers runs only inside a Scwrap instance, whose front desk holds the proxy; use @scwrap/platform-apify/node elsewhere",
    // oxlint-disable-next-line typescript/promise-function-async -- proxyFetch is the front desk's RPC method, a Promise boundary.
    send: (credentials, request) => credentials.proxyFetch(request, proxyRoute),
  });

export const apifyProxy = Layer.succeed(ProxiedHttpClient, {
  route: (proxyRoute: ProxyRoute) => Effect.succeed(routed(proxyRoute)),
});
