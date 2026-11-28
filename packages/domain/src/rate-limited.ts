import { Schema } from "effect";

export class RateLimited extends Schema.TaggedError<RateLimited>()(
  "RateLimited",
  {
    reason: Schema.String,
  }
) {}
