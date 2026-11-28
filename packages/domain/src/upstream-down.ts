import { Schema } from "effect";

export class UpstreamDown extends Schema.TaggedError<UpstreamDown>()(
  "UpstreamDown",
  {
    reason: Schema.String,
  }
) {}
