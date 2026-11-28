import { glyphCanvas } from "./glyph-image.js";

const matchAngles = Array.from({ length: 25 }, (_, step) => -36 + step * 3);

const cell = (canvas: Float32Array, index: number) => canvas[index] ?? 0;

export const rotate = (canvas: Float32Array, degrees: number) => {
  const rotated = new Float32Array(glyphCanvas * glyphCanvas);
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const centre = (glyphCanvas - 1) / 2;

  for (let y = 0; y < glyphCanvas; y += 1) {
    for (let x = 0; x < glyphCanvas; x += 1) {
      const sourceX = cos * (x - centre) + sin * (y - centre) + centre;
      const sourceY = -sin * (x - centre) + cos * (y - centre) + centre;
      const left = Math.floor(sourceX);
      const top = Math.floor(sourceY);

      if (
        left >= 0 &&
        top >= 0 &&
        left + 1 < glyphCanvas &&
        top + 1 < glyphCanvas
      ) {
        const fx = sourceX - left;
        const fy = sourceY - top;
        const index = top * glyphCanvas + left;

        rotated[y * glyphCanvas + x] =
          cell(canvas, index) * (1 - fx) * (1 - fy) +
          cell(canvas, index + 1) * fx * (1 - fy) +
          cell(canvas, index + glyphCanvas) * (1 - fx) * fy +
          cell(canvas, index + glyphCanvas + 1) * fx * fy;
      }
    }
  }

  return rotated;
};

const kernel = [0.25, 0.5, 0.25] as const;

const blurPass = (canvas: Float32Array, horizontal: boolean) => {
  const blurred = new Float32Array(glyphCanvas * glyphCanvas);

  for (let y = 0; y < glyphCanvas; y += 1) {
    for (let x = 0; x < glyphCanvas; x += 1) {
      let sum = 0;

      for (const [offset, weight] of [
        [-1, kernel[0]],
        [0, kernel[1]],
        [1, kernel[2]],
      ] as const) {
        const sampleX = horizontal ? x + offset : x;
        const sampleY = horizontal ? y : y + offset;

        if (
          sampleX >= 0 &&
          sampleY >= 0 &&
          sampleX < glyphCanvas &&
          sampleY < glyphCanvas
        ) {
          sum += cell(canvas, sampleY * glyphCanvas + sampleX) * weight;
        }
      }

      blurred[y * glyphCanvas + x] = sum;
    }
  }

  return blurred;
};

export const blur = (canvas: Float32Array) =>
  blurPass(blurPass(canvas, true), false);

const magnitude = (canvas: Float32Array) => {
  let sum = 0;

  for (const value of canvas) {
    sum += value * value;
  }

  return Math.sqrt(sum) || 1;
};

interface SparseCanvas {
  readonly magnitude: number;
  readonly values: Float32Array;
  readonly xs: Int16Array;
  readonly ys: Int16Array;
}

const sparse = (canvas: Float32Array): SparseCanvas => {
  const indices = [...canvas.keys()].filter((index) => cell(canvas, index) > 0);

  return {
    magnitude: magnitude(canvas),
    values: Float32Array.from(indices, (index) => cell(canvas, index)),
    xs: Int16Array.from(indices, (index) => index % glyphCanvas),
    ys: Int16Array.from(indices, (index) => Math.floor(index / glyphCanvas)),
  };
};

interface DenseCanvas {
  readonly canvas: Float32Array;
  readonly magnitude: number;
}

const dense = (canvas: Float32Array): DenseCanvas => ({
  canvas,
  magnitude: magnitude(canvas),
});

const correlation = (left: SparseCanvas, right: DenseCanvas, shift: number) => {
  let best = 0;

  for (let dy = -shift; dy <= shift; dy += 1) {
    for (let dx = -shift; dx <= shift; dx += 1) {
      let sum = 0;

      for (let entry = 0; entry < left.values.length; entry += 1) {
        const x = (left.xs[entry] ?? 0) + dx;
        const y = (left.ys[entry] ?? 0) + dy;

        if (x >= 0 && y >= 0 && x < glyphCanvas && y < glyphCanvas) {
          sum +=
            (left.values[entry] ?? 0) * cell(right.canvas, y * glyphCanvas + x);
        }
      }

      best = Math.max(best, sum);
    }
  }

  return best / (left.magnitude * right.magnitude);
};

export const similarity = (
  left: Float32Array,
  right: Float32Array,
  shift: number
) => correlation(sparse(left), dense(right), shift);

export interface LetterScore {
  readonly letter: string;
  readonly score: number;
}

export interface LetterVariants {
  readonly letter: string;
  readonly variants: readonly DenseCanvas[];
}

export const expandPrototypes = (
  prototypes: ReadonlyMap<string, Float32Array>
): readonly LetterVariants[] =>
  [...prototypes].map(([letter, prototype]) => ({
    letter,
    variants: matchAngles.map((angle) => dense(blur(rotate(prototype, angle)))),
  }));

export const rankLetters = (
  canvas: Float32Array,
  letters: readonly LetterVariants[]
): readonly LetterScore[] => {
  const glyph = sparse(canvas);

  return letters
    .map(({ letter, variants }) => ({
      letter,
      score: Math.max(
        ...variants.map((variant) => correlation(glyph, variant, 1))
      ),
    }))
    .toSorted((left, right) => right.score - left.score);
};

const candidatesPerGlyph = 5;

interface Word {
  readonly score: number;
  readonly weakest: number;
  readonly word: string;
}

const bestWordFrom = (
  ranks: readonly (readonly LetterScore[])[],
  position: number,
  used: ReadonlySet<string>
): Word | null => {
  const candidates = ranks[position];

  if (candidates === undefined) {
    return { score: 0, weakest: 1, word: "" };
  }

  let best: Word | null = null;

  for (const { letter, score } of candidates.slice(0, candidatesPerGlyph)) {
    const rest = used.has(letter)
      ? null
      : bestWordFrom(ranks, position + 1, new Set([...used, letter]));

    if (rest !== null && (best === null || score + rest.score > best.score)) {
      best = {
        score: score + rest.score,
        weakest: Math.min(score, rest.weakest),
        word: letter + rest.word,
      };
    }
  }

  return best;
};

const greedyWord = (ranks: readonly (readonly LetterScore[])[]): Word => {
  const top = ranks.map((candidates) => candidates[0]);

  return {
    score: 0,
    weakest: Math.min(1, ...top.map((choice) => choice?.score ?? 0)),
    word: top.map((choice) => choice?.letter ?? "").join(""),
  };
};

export const bestWord = (
  ranks: readonly (readonly LetterScore[])[],
  distinctLetters: boolean
) =>
  distinctLetters
    ? (bestWordFrom(ranks, 0, new Set()) ?? greedyWord(ranks))
    : greedyWord(ranks);
