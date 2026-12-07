import { Config, Effect, Option, Schema } from "effect";

const TraceHeaders = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.String)
);

const TraceProtocol = Schema.Literals(["http/json", "http/protobuf"]);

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
    Effect.map(Option.filter((value) => value.trim() !== ""))
  );

const isHttpsUrl = (value: string) =>
  URL.canParse(value) && new URL(value).protocol === "https:";

const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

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

    const rawHeaders = yield* setting("SCWRAP_INSTANCE_TRACES_HEADERS");

    const headers = yield* Schema.decodeUnknownEffect(TraceHeaders)(
      Option.getOrElse(rawHeaders, () => "{}")
    ).pipe(
      Effect.mapError(
        () =>
          new InstanceTracesInvalid({
            reason:
              "SCWRAP_INSTANCE_TRACES_HEADERS must be a JSON object of header names to string values",
          })
      )
    );

    if (!Object.keys(headers).every((name) => headerName.test(name))) {
      return yield* new InstanceTracesInvalid({
        reason:
          "SCWRAP_INSTANCE_TRACES_HEADERS has a key that is not a valid HTTP header name",
      });
    }

    const token = Option.isSome(yield* setting("SCWRAP_INSTANCE_TRACES_TOKEN"));

    if (
      token &&
      Object.keys(headers).some(
        (name) => name.toLowerCase() === "authorization"
      )
    ) {
      return yield* new InstanceTracesInvalid({
        reason:
          "SCWRAP_INSTANCE_TRACES_TOKEN sets the authorization header; remove authorization from SCWRAP_INSTANCE_TRACES_HEADERS or unset the token",
      });
    }

    const protocol = yield* Schema.decodeUnknownEffect(TraceProtocol)(
      Option.getOrElse(
        yield* setting("SCWRAP_INSTANCE_TRACES_PROTOCOL"),
        () => "http/json"
      ).trim()
    ).pipe(
      Effect.mapError(
        () =>
          new InstanceTracesInvalid({
            reason:
              "SCWRAP_INSTANCE_TRACES_PROTOCOL must be http/json or http/protobuf",
          })
      )
    );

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
      headers: Option.isSome(rawHeaders),
      link: Option.getOrNull(link),
      protocol,
      token,
      url: url.value,
    });
  }
);
