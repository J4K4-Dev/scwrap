import { glyphCanvas, glyphReader } from "./glyph-image.js";
import type { GlyphSettings } from "./glyph-image.js";
import { blur, rotate, similarity } from "./glyph-matching.js";

export interface LabelledCaptcha {
  readonly answer: string;
  readonly jpeg: Uint8Array;
}

const alignmentAngles = Array.from({ length: 71 }, (_, step) => -70 + step * 2);

const alignmentRounds = 2;

const bestAngle = (instance: Float32Array, target: Float32Array) => {
  const blurredTarget = blur(target);
  let best = { angle: 0, score: -1 };

  for (const angle of alignmentAngles) {
    const score = similarity(blur(rotate(instance, angle)), blurredTarget, 2);

    if (score > best.score) {
      best = { angle, score };
    }
  }

  return best.angle;
};

const mean = (canvases: readonly Float32Array[]) => {
  const sum = new Float32Array(glyphCanvas * glyphCanvas);

  for (const canvas of canvases) {
    for (let index = 0; index < sum.length; index += 1) {
      sum[index] = (sum[index] ?? 0) + (canvas[index] ?? 0) / canvases.length;
    }
  }

  return sum;
};

interface Alignment {
  readonly angles: readonly number[];
  readonly seed: Float32Array;
}

const alignTo = (
  instances: readonly Float32Array[],
  target: Float32Array
): Alignment => {
  const angles = instances.map((instance) => bestAngle(instance, target));

  return {
    angles,
    seed: mean(
      instances.map((instance, index) => rotate(instance, angles[index] ?? 0))
    ),
  };
};

const prototypeOf = (instances: readonly Float32Array[]) => {
  let alignment: Alignment = {
    angles: instances.map(() => 0),
    seed: instances[0] ?? new Float32Array(glyphCanvas * glyphCanvas),
  };

  for (let round = 0; round < alignmentRounds; round += 1) {
    alignment = alignTo(instances, alignment.seed);
  }

  let angleSum = 0;

  for (const angle of alignment.angles) {
    angleSum += angle;
  }

  return Uint8Array.from(
    rotate(alignment.seed, -angleSum / alignment.angles.length),
    (value) => Math.round(value * 255)
  );
};

export const trainGlyphModel = (
  settings: GlyphSettings & { readonly distinctLetters: boolean },
  captchas: readonly LabelledCaptcha[]
) => {
  const captchaGlyphs = glyphReader(settings);
  const instances = new Map<string, Float32Array[]>();

  for (const { answer, jpeg } of captchas) {
    const glyphs = captchaGlyphs(jpeg);

    if (glyphs.length === answer.length) {
      for (const [index, glyph] of glyphs.entries()) {
        const letter = answer[index] ?? "";
        instances.set(letter, [...(instances.get(letter) ?? []), glyph]);
      }
    }
  }

  return {
    ...settings,
    prototypes: Object.fromEntries(
      [...instances]
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([letter, canvases]) => [letter, prototypeOf(canvases)] as const)
    ),
  };
};
