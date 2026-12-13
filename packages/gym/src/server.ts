// @effect-diagnostics nodeBuiltinImport:off -- The local gym serves tests from a Node HTTP server.
import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { HttpServer } from "effect/http";

import { gymHandler } from "./app.js";
import type { GymOptions } from "./app.js";
import { connect } from "./client.js";
import { GymStore } from "./store.js";

export const serve = Effect.fnUntraced(function* serve(
  options: GymOptions = {}
) {
  const context = yield* Layer.build(
    Layer.merge(
      NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 }),
      GymStore.memory()
    )
  );

  yield* HttpServer.serveEffect(Effect.interruptible(gymHandler(options))).pipe(
    Effect.provideContext(context)
  );

  const address = yield* HttpServer.addressFormattedWith(Effect.succeed).pipe(
    Effect.provideContext(context)
  );

  return yield* connect(address);
});
