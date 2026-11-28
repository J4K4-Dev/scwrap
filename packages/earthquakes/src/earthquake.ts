import { Schema } from "effect";

export const EarthquakeQuery = Schema.Struct({
  minMagnitude: Schema.Literals(["significant", "4.5", "2.5"]),
  period: Schema.Literals(["hour", "day", "week"]),
});

export const Earthquake = Schema.Struct({
  depthKm: Schema.Finite,
  id: Schema.NonEmptyString,
  latitude: Schema.Finite.check(
    Schema.isBetween({ maximum: 90, minimum: -90 })
  ),
  longitude: Schema.Finite.check(
    Schema.isBetween({ maximum: 180, minimum: -180 })
  ),
  magnitude: Schema.NullOr(Schema.Finite),
  place: Schema.NullOr(Schema.NonEmptyString),
  time: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  ),
  tsunamiFlag: Schema.Boolean,
  url: Schema.String.check(Schema.isPattern(/^https:\/\//u)),
});

export type EarthquakeType = typeof Earthquake.Type;
