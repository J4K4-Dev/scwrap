// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Query, Router } from "@effect/ui";
import { BrowserHost, BrowserRouter } from "@effect/ui/html";
import { Effect, Layer } from "effect";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient } from "effect/http";

import { instanceKey, tokenKey } from "./app-message.js";
import { App } from "./app.js";
import { queries } from "./queries/index.js";
import { AppRoute } from "./routes.js";

const props = Effect.map(Router.currentRoute(AppRoute), (route) => ({
  instance: localStorage.getItem(instanceKey) ?? "",
  origin: location.origin,
  route,
  token: sessionStorage.getItem(tokenKey) ?? "",
}));

const root = document.querySelector("#root");

if (root !== null) {
  BrowserHost.mount(App, props, root).pipe(
    Layer.provide([...queries, Query.layer()]),
    Layer.provide([
      BrowserRouter.layerHash({ routes: AppRoute }),
      FetchHttpClient.layer,
      SecureRandom.layerWebCrypto,
    ]),
    Layer.launch,
    Effect.runFork
  );
}
