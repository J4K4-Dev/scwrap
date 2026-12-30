import { Data, Effect, Option, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

class SurfskyFailure extends Data.TaggedError("SurfskyFailure")<{
  readonly operation: "start" | "stop" | "endpoint";
}> {}

const Session = Schema.Struct({
  internal_uuid: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/iu)),
  ws_url: Schema.optional(Schema.Unknown),
});

const Stopped = Schema.Struct({
  cost: Schema.optional(Schema.Unknown),
  success: Schema.Literal(true),
});

const receipt = Schema.decodeUnknownOption(
  Schema.Struct({
    billed_seconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    status: Schema.Literal("ended"),
    total_cost: Schema.NumberFromString.check(
      Schema.isFinite(),
      Schema.isGreaterThanOrEqualTo(0)
    ),
    traffic_bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  })
);

const post = Effect.fnUntraced(function* post(
  key: Redacted.Redacted,
  request: HttpClientRequest.HttpClientRequest
) {
  const response = yield* HttpClient.execute(
    HttpClientRequest.setHeader(
      request,
      "X-Cloud-Api-Token",
      Redacted.value(key)
    )
  ).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.withTracerEnabled(false)
  );

  yield* Effect.annotateCurrentSpan("surfsky.status", response.status);

  if (response.status !== 200) {
    return yield* Effect.fail(response.status);
  }

  return yield* response.json;
});

export const stopSurfsky = Effect.fn("Surfsky.stop")(function* stopSurfsky(
  key: Redacted.Redacted,
  id: string,
  baseUrl: string
) {
  const stopped = yield* post(
    key,
    HttpClientRequest.post(`${baseUrl}/profiles/${id}/stop`)
  ).pipe(
    Effect.timeout("10 seconds"),
    Effect.flatMap(Schema.decodeUnknownEffect(Stopped)),
    Effect.mapError(() => new SurfskyFailure({ operation: "stop" }))
  );

  const cost = receipt(stopped.cost);

  if (Option.isNone(cost)) {
    return { bytes: undefined, millis: undefined, totalCost: undefined };
  }

  return {
    bytes: cost.value.traffic_bytes,
    millis: cost.value.billed_seconds * 1000,
    totalCost: cost.value.total_cost,
  };
});

export const openSurfsky = Effect.fn("Surfsky.open")(function* openSurfsky(
  key: Redacted.Redacted,
  country: string | undefined,
  baseUrl: string
) {
  const request = HttpClientRequest.post(`${baseUrl}/profiles/one_time`).pipe(
    HttpClientRequest.bodyJsonUnsafe({
      proxy:
        country === undefined
          ? undefined
          : { country: country.toLowerCase(), type: "residential" },
    })
  );

  const session = yield* post(key, request).pipe(
    Effect.timeout("30 seconds"),
    Effect.flatMap(Schema.decodeUnknownEffect(Session)),
    Effect.mapError(() => new SurfskyFailure({ operation: "start" }))
  );

  const id = session.internal_uuid;
  const cdpUrl = `${baseUrl.replace(/^https:/u, "wss:")}/proxy/${id}`;

  if (session.ws_url !== cdpUrl) {
    yield* stopSurfsky(key, id, baseUrl);

    return yield* new SurfskyFailure({ operation: "endpoint" });
  }

  return { cdpUrl: Redacted.make(cdpUrl), id };
});
