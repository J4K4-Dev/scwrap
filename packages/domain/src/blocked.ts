import { Schema } from "effect";

export class Blocked extends Schema.TaggedError<Blocked>()("Blocked", {
  reason: Schema.String,
}) {}
