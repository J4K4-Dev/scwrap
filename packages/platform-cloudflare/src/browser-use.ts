import { Effect, Redacted, Schedule, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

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

const StoppedSession = Schema.Struct({
  finishedAt: Schema.optional(Schema.NullOr(Schema.String)),
  proxyUsedMb: Schema.optional(Schema.String),
  startedAt: Schema.optional(Schema.String),
  status: Schema.Literal("stopped"),
});

export const stopBrowserUse = Effect.fn("BrowserUse.stop")(
  function* stopBrowserUse(key: Redacted.Redacted, id: string) {
    const client = yield* browserUseApi(key);

    yield* Effect.annotateCurrentSpan({ "browserUse.session.id": id });

    return yield* client
      .execute(
        HttpClientRequest.patch(`/browsers/${id}`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ action: "stop" })
        )
      )
      .pipe(
        Effect.andThen(() => client.get(`/browsers/${id}`)),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(StoppedSession)),
        Effect.timeout("10 seconds"),
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 2 }),
        Effect.map((stopped) => {
          const millis =
            Date.parse(stopped.finishedAt ?? "") -
            Date.parse(stopped.startedAt ?? "");

          return {
            millis: Number.isFinite(millis) ? millis : undefined,
            proxyUsedMb: Number(stopped.proxyUsedMb ?? "0") || 0,
          };
        })
      );
  }
);
