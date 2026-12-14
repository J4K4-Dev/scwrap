import { Effect, Schema } from "effect";
import type { HttpClientRequest } from "effect/http";

import type { Blocked } from "./blocked.js";
import { Connection } from "./connection.js";
import type { ConnectionCalls } from "./connection.js";
import { httpStatusFailure } from "./http-failure.js";
import type { InvalidInput } from "./invalid-input.js";
import { QuotaExhausted } from "./quota-exhausted.js";
import type { RateLimited } from "./rate-limited.js";
import { SchemaDrift } from "./schema-drift.js";
import { UpstreamDown } from "./upstream-down.js";

export type WebRequestError =
  | InvalidInput
  | SchemaDrift
  | QuotaExhausted
  | Blocked
  | RateLimited
  | UpstreamDown;

export const webUrl = (value: string) => {
  const url = URL.parse(value);

  return (
    url !== null &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === ""
  );
};

export const webRequest = (
  provider: "oxylabs-web" | "scraperapi",
  connection: ConnectionCalls["oxylabs-web" | "scraperapi"],
  name: string | undefined
) => {
  const client = Connection.httpClient(
    // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC boundary.
    (request) => connection.fetch(request),
    { [`scwrap.${provider}.connection`]: name ?? "default" }
  );

  const deadline = provider === "scraperapi" ? "90 seconds" : "150 seconds";

  return Effect.fnUntraced(function* send<S extends Schema.Top>(
    request: HttpClientRequest.HttpClientRequest,
    schema: S
  ) {
    const text = yield* Effect.gen(function* read() {
      const response = yield* client.execute(request);
      const { status } = response;

      if (status >= 200 && status < 300) {
        return yield* response.text;
      }

      const reason = `${provider} answered ${status}`;

      if (status === 403 && provider === "scraperapi") {
        return yield* new QuotaExhausted({ reason });
      }

      return yield* httpStatusFailure<QuotaExhausted | UpstreamDown>(
        status,
        reason,
        {
          401: () => new UpstreamDown({ reason }),
          402: () => new QuotaExhausted({ reason }),
        }
      );
    }).pipe(
      Effect.timeoutOrElse({
        duration: deadline,
        orElse: () =>
          Effect.fail(
            new UpstreamDown({
              reason: `${provider} did not answer within ${deadline}`,
            })
          ),
      }),
      Effect.catchTag("HttpClientError", () =>
        Effect.fail(new UpstreamDown({ reason: `${provider} request failed` }))
      )
    );

    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError(
        () =>
          new SchemaDrift({
            reason: `${provider} returned an unexpected response`,
            sample: "",
          })
      )
    );
  });
};
