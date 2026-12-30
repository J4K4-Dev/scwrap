import { NodeHttpClient } from "@effect/platform-node";
import { ProxiedHttpClient } from "@scwrap/domain";
import type { ProxyRoute } from "@scwrap/domain";
import { Effect, Layer, Redacted } from "effect";
import { HttpClient } from "effect/http";

import { apifyProxyEndpoint } from "./proxy.js";

export const apifyProxy = Layer.succeed(ProxiedHttpClient, {
  provider: "apify-proxy",
  route: Effect.fn("ApifyProxy.route")(function* route(proxyRoute: ProxyRoute) {
    const { egress, password, server, username } = yield* apifyProxyEndpoint(
      proxyRoute
    ).pipe(Effect.orDie);

    const proxy = new URL(server);
    proxy.username = username;
    proxy.password = Redacted.value(password);

    const agent = yield* NodeHttpClient.makeAgent({
      proxyEnv: { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href },
    });

    const client = yield* NodeHttpClient.makeNodeHttp.pipe(
      Effect.provideService(NodeHttpClient.HttpAgent, agent)
    );

    return HttpClient.transform(client, (response) =>
      Effect.andThen(Effect.annotateCurrentSpan(egress), response)
    );
  }),
});
