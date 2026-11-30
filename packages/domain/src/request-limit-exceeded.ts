import { Schema } from "effect";

export class RequestLimitExceeded extends Schema.TaggedError<RequestLimitExceeded>()(
  "RequestLimitExceeded",
  { reason: Schema.String }
) {}
