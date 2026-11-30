import { Config, Effect, Option, Schema } from "effect";

const TraceHeaders = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.String)
);

class InstanceTracesInvalid extends Schema.TaggedError<InstanceTracesInvalid>()(
  "InstanceTracesInvalid",
  { reason: Schema.String }
) {
  override get message() {
    return this.reason;
  }
}

const setting = (variable: string) =>
  Config.option(Config.String(variable)).pipe(
    Effect.map(Option.filter((value) => value !== ""))
  );

const isHttpsUrl = (value: string) =>
  URL.canParse(value) && new URL(value).protocol === "https:";

export const instanceTraces = Effect.fn("InstanceTraces.settings")(
  function* instanceTraces() {
    const url = yield* setting("SCWRAP_INSTANCE_TRACES_URL");

    if (Option.isNone(url)) {
      return Option.none();
    }

    if (!isHttpsUrl(url.value)) {
      return yield* new InstanceTracesInvalid({
        reason:
          "SCWRAP_INSTANCE_TRACES_URL must be the HTTPS URL of an OTLP/HTTP traces endpoint",
      });
    }

    const headers = yield* Schema.decodeUnknownEffect(TraceHeaders)(
      Option.getOrElse(
        yield* setting("SCWRAP_INSTANCE_TRACES_HEADERS"),
        () => "{}"
      )
    ).pipe(
      Effect.mapError(
        () =>
          new InstanceTracesInvalid({
            reason:
              "SCWRAP_INSTANCE_TRACES_HEADERS must be a JSON object of header names to string values",
          })
      )
    );

    if (
      Object.keys(headers).some(
        (name) => name.toLowerCase() === "authorization"
      )
    ) {
      return yield* new InstanceTracesInvalid({
        reason:
          "SCWRAP_INSTANCE_TRACES_HEADERS holds no credentials; set SCWRAP_INSTANCE_TRACES_TOKEN for the authorization header",
      });
    }

    const link = yield* setting("SCWRAP_INSTANCE_TRACES_LINK");

    if (
      Option.isSome(link) &&
      (!link.value.includes("{traceId}") ||
        !isHttpsUrl(link.value.replaceAll("{traceId}", "0")))
    ) {
      return yield* new InstanceTracesInvalid({
        reason:
          "SCWRAP_INSTANCE_TRACES_LINK must be an HTTPS URL template containing {traceId}",
      });
    }

    return Option.some({
      headers: JSON.stringify(
        Object.fromEntries(
          Object.entries(headers).toSorted(([a], [b]) => a.localeCompare(b))
        )
      ),
      link: Option.getOrNull(link),
      token: Option.isSome(yield* setting("SCWRAP_INSTANCE_TRACES_TOKEN")),
      url: url.value,
    });
  }
);
