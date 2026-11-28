import { Schema } from "effect";

export class SchemaDrift extends Schema.TaggedError<SchemaDrift>()(
  "SchemaDrift",
  {
    reason: Schema.String,
    sample: Schema.String,
  }
) {}
