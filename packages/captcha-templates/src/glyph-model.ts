import { Schema } from "effect";

const Count = Schema.Int.check(Schema.isGreaterThan(0));

export const GlyphModel = Schema.Struct({
  darkLuminance: Schema.Finite.check(
    Schema.isBetween({ maximum: 255, minimum: 0 })
  ),
  distinctLetters: Schema.Boolean,
  glyphs: Count,
  height: Count,
  minimumComponent: Count,
  openingSize: Count,
  prototypes: Schema.Record(Schema.String, Schema.Uint8ArrayFromBase64),
  width: Count,
});

export type GlyphModelType = typeof GlyphModel.Type;
