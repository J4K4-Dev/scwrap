import { Schema } from "effect";

export const TextCaptchaReading = Schema.Struct({
  confidence: Schema.Finite.check(Schema.isBetween({ maximum: 1, minimum: 0 })),
  solver: Schema.NonEmptyString,
  text: Schema.NonEmptyString,
});

export type TextCaptchaReadingType = typeof TextCaptchaReading.Type;
