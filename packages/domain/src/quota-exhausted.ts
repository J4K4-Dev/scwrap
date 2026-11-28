import { Schema } from "effect";

export class QuotaExhausted extends Schema.TaggedError<QuotaExhausted>()(
  "QuotaExhausted",
  {
    reason: Schema.String,
  }
) {}
