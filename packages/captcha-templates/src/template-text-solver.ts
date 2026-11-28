import { CaptchaUnreadable, TextCaptchaSolver } from "@scwrap/domain";
import type { TextCaptcha } from "@scwrap/domain";
import { Effect, Schema } from "effect";

import { glyphReader } from "./glyph-image.js";
import {
  bestWord,
  blur,
  expandPrototypes,
  rankLetters,
} from "./glyph-matching.js";
import { GlyphModel } from "./glyph-model.js";
import type { GlyphModelType } from "./glyph-model.js";

const unreadable = (solver: string, reason: string) =>
  new CaptchaUnreadable({ reason, solver });

export const makeTemplateTextSolver = (
  model: GlyphModelType,
  solver = "templates"
) => {
  const captchaGlyphs = glyphReader(model);

  const letters = expandPrototypes(
    new Map(
      Object.entries(model.prototypes).map(([letter, bytes]) => [
        letter,
        Float32Array.from(bytes, (value) => value / 255),
      ])
    )
  );

  return TextCaptchaSolver.of({
    read: Effect.fn("TemplateTextSolver.read")(function* read(
      captcha: TextCaptcha
    ) {
      if (captcha.mediaType !== "image/jpeg") {
        return yield* unreadable(solver, `cannot decode ${captcha.mediaType}`);
      }

      const expected = captcha.length ?? model.glyphs;

      const glyphs = yield* Effect.try({
        catch: (cause) =>
          unreadable(solver, `JPEG decoding failed: ${String(cause)}`),
        try: () => captchaGlyphs(captcha.image),
      });

      if (glyphs.length !== expected) {
        return yield* unreadable(
          solver,
          `segmented ${glyphs.length} glyphs instead of ${expected}`
        );
      }

      const word = bestWord(
        glyphs.map((glyph) => rankLetters(blur(glyph), letters)),
        model.distinctLetters
      );

      yield* Effect.annotateCurrentSpan({
        "captcha.confidence": word.weakest,
        "captcha.solver": solver,
      });

      return {
        confidence: Math.min(1, Math.max(0, word.weakest)),
        solver,
        text: word.word,
      };
    }),
  });
};

export const glyphModelSolver = (
  model: typeof GlyphModel.Encoded,
  solver = "templates"
) =>
  Effect.map(
    Schema.decodeEffect(GlyphModel)(model).pipe(Effect.orDie),
    (decoded) => makeTemplateTextSolver(decoded, solver)
  );
