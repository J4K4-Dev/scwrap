import { Config, Effect, Match, Redacted, Schedule, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { browserRunSession } from "./browser-run.js";
import { RunnerFailure } from "./runner-protocol.js";

const Session = Schema.Struct({
  cdpUrl: Schema.RedactedFromValue(Schema.NonEmptyString),
  id: Schema.String.check(Schema.isUUID()),
});

export const browserUseSession = Effect.fn("BrowserUse.session")(
  function* browserUseSession(key: Redacted.Redacted) {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(
        HttpClientRequest.prependUrl("https://api.browser-use.com/api/v4")
      ),
      HttpClient.mapRequest(
        HttpClientRequest.setHeader(
          "X-Browser-Use-API-Key",
          Redacted.value(key)
        )
      ),
      HttpClient.filterStatusOk
    );

    const session = yield* Effect.acquireRelease(
      client
        .execute(
          HttpClientRequest.post("/browsers").pipe(
            HttpClientRequest.bodyJsonUnsafe({
              proxyCountryCode: "fr",
              timeout: 5,
            })
          )
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Session)),
          Effect.timeout("30 seconds"),
          Effect.mapError(
            () =>
              new RunnerFailure({
                reason: "Browser Use session creation failed",
              })
          )
        ),
      ({ id }) =>
        client
          .execute(
            HttpClientRequest.patch(`/browsers/${id}`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ action: "stop" })
            )
          )
          .pipe(
            Effect.andThen(() => client.get(`/browsers/${id}`)),
            Effect.flatMap(
              HttpClientResponse.schemaBodyJson(
                Schema.Struct({ status: Schema.Literal("stopped") })
              )
            ),
            Effect.timeout("10 seconds"),
            Effect.retry({ schedule: Schedule.spaced("1 second"), times: 2 }),
            Effect.mapError(
              () =>
                new RunnerFailure({
                  reason: `Browser Use session ${id} could not be stopped; its five-minute timeout remains active`,
                })
            ),
            Effect.orDie
          )
    );

    yield* Effect.annotateCurrentSpan({ "browserUse.session.id": session.id });

    return { endpoint: Redacted.value(session.cdpUrl) };
  }
);

export const runBrowser = (provider: boolean | "browser-use" | "browser-run") =>
  Match.value(provider).pipe(
    Match.when(false, () =>
      Effect.succeed<{
        readonly endpoint?: string;
        readonly headers?: Readonly<Record<string, string>>;
      }>({})
    ),
    Match.when("browser-run", () => browserRunSession()),
    Match.orElse(() =>
      Config.Redacted("BROWSER_USE_API_KEY").pipe(
        Effect.mapError(
          () => new RunnerFailure({ reason: "Browser Use is not configured" })
        ),
        Effect.flatMap(browserUseSession)
      )
    )
  );
