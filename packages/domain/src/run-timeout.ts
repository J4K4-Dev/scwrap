import { Schema } from "effect";

export class RunTimeout extends Schema.TaggedError<RunTimeout>()("RunTimeout", {
  reason: Schema.String,
}) {}
