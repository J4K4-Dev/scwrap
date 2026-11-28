import { NodeHttpClient } from "@effect/platform-node";
import { Effect, Redacted } from "effect";

import { apifyProxyVia } from "./proxy.js";

export const apifyProxy = apifyProxyVia(
  Effect.fnUntraced(function* nodeClient({ password, server, username }) {
    const proxy = new URL(server);
    proxy.username = username;
    proxy.password = Redacted.value(password);

    const agent = yield* NodeHttpClient.makeAgent({
      proxyEnv: { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href },
    });

    return yield* NodeHttpClient.makeNodeHttp.pipe(
      Effect.provideService(NodeHttpClient.HttpAgent, agent)
    );
  })
);
