import { Config, Effect, Match, Redacted, Schedule, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { RunnerFailure } from "./runner-protocol.js";

const Session = Schema.Struct({
  cdpUrl: Schema.RedactedFromValue(Schema.NonEmptyString),
  id: Schema.String.check(Schema.isUUID()),
});

const browserUseApi = Effect.fnUntraced(function* browserUseApi(
  key: Redacted.Redacted
) {
  return (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(
      HttpClientRequest.prependUrl("https://api.browser-use.com/api/v4")
    ),
    HttpClient.mapRequest(
      HttpClientRequest.setHeader("X-Browser-Use-API-Key", Redacted.value(key))
    ),
    HttpClient.filterStatusOk
  );
});

const proxyCountryCode = (country: string | undefined) => {
  if (country === undefined) {
    return null;
  }

  return country === "GB" ? "uk" : country.toLowerCase();
};

export const openBrowserUse = Effect.fn("BrowserUse.open")(
  function* openBrowserUse(
    key: Redacted.Redacted,
    options: {
      readonly country: string | undefined;
      readonly timeoutMinutes: number;
    }
  ) {
    const client = yield* browserUseApi(key);

    const session = yield* client
      .execute(
        HttpClientRequest.post("/browsers").pipe(
          HttpClientRequest.bodyJsonUnsafe({
            proxyCountryCode: proxyCountryCode(options.country),
            timeout: options.timeoutMinutes,
          })
        )
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Session)),
        Effect.timeout("30 seconds")
      );

    yield* Effect.annotateCurrentSpan({
      "browserUse.location": options.country ?? "any",
      "browserUse.session.id": session.id,
    });

    return session;
  }
);

export const stopBrowserUse = Effect.fn("BrowserUse.stop")(
  function* stopBrowserUse(key: Redacted.Redacted, id: string) {
    const client = yield* browserUseApi(key);

    yield* Effect.annotateCurrentSpan({ "browserUse.session.id": id });
    yield* client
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
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 2 })
      );
  }
);

export const browserUseSession = (key: Redacted.Redacted) =>
  Effect.acquireRelease(
    openBrowserUse(key, { country: "FR", timeoutMinutes: 5 }).pipe(
      Effect.mapError(
        () =>
          new RunnerFailure({
            reason: "Browser Use session creation failed",
          })
      )
    ),
    ({ id }) =>
      stopBrowserUse(key, id).pipe(
        Effect.mapError(
          () =>
            new RunnerFailure({
              reason: `Browser Use session ${id} could not be stopped; its five-minute timeout remains active`,
            })
        ),
        Effect.orDie
      )
  ).pipe(Effect.map(({ cdpUrl }) => ({ endpoint: Redacted.value(cdpUrl) })));

export const runBrowser = (provider: boolean | "browser-use") =>
  Match.value(provider).pipe(
    Match.when(false, () =>
      Effect.succeed<{
        readonly endpoint?: string;
        readonly headers?: Readonly<Record<string, string>>;
      }>({})
    ),
    Match.orElse(() =>
      Config.Redacted("BROWSER_USE_API_KEY").pipe(
        Effect.mapError(
          () => new RunnerFailure({ reason: "Browser Use is not configured" })
        ),
        Effect.flatMap(browserUseSession)
      )
    )
  );
