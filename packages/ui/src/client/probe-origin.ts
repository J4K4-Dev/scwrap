// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Command } from "@effect/ui";
import { ErrorBody } from "@scwrap/client/protocol";
import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { AppMessage } from "./app-message.js";

export class ProbeOrigin extends Command.Service<ProbeOrigin>()(
  "scwrap/ProbeOrigin",
  {
    args: { origin: Schema.String },
    success: AppMessage,
  }
) {
  static readonly layer = this.toLayer(
    HttpClient.HttpClient.pipe(
      Effect.map(
        (http) =>
          ({ origin }) =>
            http.execute(HttpClientRequest.get(`${origin}/scrapers`)).pipe(
              Effect.filterOrFail((response) => response.status === 401),
              Effect.flatMap((response) => response.json),
              Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody)),
              Effect.match({
                onFailure: () =>
                  AppMessage.CompletedProbeOrigin({ origin: null }),
                onSuccess: ({ code }) =>
                  AppMessage.CompletedProbeOrigin({
                    origin: code === "unauthorized" ? origin : null,
                  }),
              })
            )
      )
    )
  );
}
