import { Schema } from "effect";

export class BrowserError extends Schema.TaggedError<BrowserError>()(
  "BrowserError",
  {
    operation: Schema.Literals([
      "open",
      "goto",
      "evaluate",
      "click",
      "waitFor",
    ]),
    reason: Schema.String,
  }
) {}
