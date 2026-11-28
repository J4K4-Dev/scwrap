import { Schema } from "effect";

export class CaptchaUnreadable extends Schema.TaggedError<CaptchaUnreadable>()(
  "CaptchaUnreadable",
  { reason: Schema.String, solver: Schema.String }
) {}
