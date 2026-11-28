import { Effect, Redacted } from "effect";

import { apifyProxyVia } from "./proxy.js";
import { socketHttpClient } from "./socket-http.js";

const sockets = Effect.promise(
  // @effect-diagnostics-next-line asyncFunction:off -- the Worker sockets module loads only when a route opens, so Node can import this provider.
  async () => await import("cloudflare:sockets")
);

export const apifyProxy = apifyProxyVia(({ password, server, username }) =>
  sockets.pipe(
    Effect.map(({ connect }) => {
      const { hostname, port } = new URL(server);

      return socketHttpClient(
        (address) => connect(address, { secureTransport: "starttls" }),
        {
          authorization: `Basic ${btoa(`${username}:${Redacted.value(password)}`)}`,
          hostname,
          port: Number(port),
        }
      );
    })
  )
);
