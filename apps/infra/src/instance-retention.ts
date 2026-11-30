import { Config, Effect, Option, Schema } from "effect";

class InstanceRetentionInvalid extends Schema.TaggedError<InstanceRetentionInvalid>()(
  "InstanceRetentionInvalid",
  { variable: Schema.String }
) {
  override get message() {
    return `${this.variable} must be a whole number of days from 1 to 3650`;
  }
}

export const instanceRetentionDays = Effect.fn("InstanceRetention.days")(
  function* instanceRetentionDays(variable: string) {
    const value = yield* Config.option(Config.String(variable));

    if (Option.isNone(value) || value.value.trim() === "") {
      return 30;
    }

    return yield* Schema.decodeUnknownEffect(
      Schema.NumberFromString.pipe(
        Schema.decodeTo(
          Schema.Int.check(Schema.isBetween({ maximum: 3650, minimum: 1 }))
        )
      )
    )(value.value.trim()).pipe(
      Effect.mapError(() => new InstanceRetentionInvalid({ variable }))
    );
  }
);
