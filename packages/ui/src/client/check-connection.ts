// @effect-diagnostics experimentalApiUsage:off -- @scwrap/ui is built on Effect UI, whose whole API is experimental.
import { Command } from "@effect/ui";
import { ScraperCatalog } from "@scwrap/client/protocol";
import { Effect, Redacted, Schema } from "effect";
import { identity } from "effect/Function";
import { HttpClient, HttpClientRequest } from "effect/http";

import { reasonOfResponse, send } from "./api.js";
import { AppMessage, instanceKey, Secret, tokenKey } from "./app-message.js";

export class CheckConnection extends Command.Service<CheckConnection>()(
  "scwrap/CheckConnection",
  {
    args: { instance: Schema.String, token: Secret },
    success: AppMessage,
  }
) {
  static readonly layer = this.toLayer(
    HttpClient.HttpClient.pipe(
      Effect.map((http) => ({ instance, token }) => {
        const connection = { instance, token: Redacted.value(token) };

        return Effect.gen(function* check() {
          const response = yield* send(
            connection,
            HttpClientRequest.get("/scrapers")
          );

          if (response.status !== 200) {
            return AppMessage.FailedCheckConnection({
              reason: yield* reasonOfResponse(response),
            });
          }

          yield* response.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ScraperCatalog)),
            Effect.mapError(() => `${instance} is not a Scwrap instance`)
          );

          yield* Effect.sync(() => {
            localStorage.setItem(instanceKey, instance);
            sessionStorage.setItem(tokenKey, connection.token);
          });

          return AppMessage.SucceededCheckConnection({ instance, token });
        }).pipe(
          Effect.match({
            onFailure: (error) =>
              AppMessage.FailedCheckConnection({
                reason: `${error}. A page opened from another origin needs that origin in the instance's SCWRAP_INSTANCE_BROWSER_ORIGINS.`,
              }),
            onSuccess: identity,
          }),
          Effect.provideService(HttpClient.HttpClient, http)
        );
      })
    )
  );
}
