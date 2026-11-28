import { Schema } from "effect";

export class TextCaptcha extends Schema.Class<TextCaptcha>("TextCaptcha")({
  alphabet: Schema.optionalKey(Schema.NonEmptyString),
  image: Schema.Uint8Array,
  length: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  mediaType: Schema.Literals(["image/jpeg", "image/png"]),
}) {}
