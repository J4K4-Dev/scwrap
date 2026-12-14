import { Config, Effect, Redacted, Schema } from "effect";

import { InstanceEnvironmentError } from "./instance-environment.js";

export const kitchenSinkTarget = Effect.fn("kitchenSinkTarget")(
  function* target(stage: string, accountId: string) {
    if (stage !== "production") {
      return {};
    }

    const id = "scwrap/kitchen-sink";
    const settings = yield* Config.Redacted("SCWRAP_INSTANCE_SCRAPER_SETTINGS");

    const expected = Schema.fromJsonString(
      Schema.Struct({
        [id]: Schema.Struct({
          CLOUDFLARE_ACCOUNT_ID: Schema.Literal(accountId),
          SCWRAP_CAPTCHA_GATEWAY_ID: Schema.Literal(
            "scwrap-captcha-production"
          ),
        }),
      })
    );

    const table = yield* Schema.decodeEffect(expected)(
      Redacted.value(settings)
    ).pipe(
      Effect.mapError(
        () =>
          new InstanceEnvironmentError({
            message: "Missing or unexpected production kitchen-sink IDs",
          })
      )
    );

    return { captchaTarget: { id, settings: table[id] } };
  }
);
