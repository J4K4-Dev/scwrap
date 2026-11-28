import jpeg from "jpeg-js";

export const glyphCanvas = 44;

export interface GlyphSettings {
  readonly darkLuminance: number;
  readonly glyphs: number;
  readonly height: number;
  readonly minimumComponent: number;
  readonly openingSize: number;
  readonly width: number;
}

interface Glyph {
  readonly pixels: readonly number[];
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
}

const pixelAt = (image: Uint8Array, index: number) => image[index] ?? 0;

const glyphWidth = (glyph: Glyph) => glyph.x1 - glyph.x0 + 1;

const glyphCentre = (glyph: Glyph) => (glyph.x0 + glyph.x1) / 2;

const firstIndexBy = (
  glyphs: readonly Glyph[],
  better: (candidate: Glyph, best: Glyph) => boolean
) => {
  let bestIndex = 0;

  for (const [index, glyph] of glyphs.entries()) {
    const best = glyphs[bestIndex];

    if (best !== undefined && better(glyph, best)) {
      bestIndex = index;
    }
  }

  return bestIndex;
};

const smallestIndex = (glyphs: readonly Glyph[]) =>
  firstIndexBy(
    glyphs,
    (candidate, best) => candidate.pixels.length < best.pixels.length
  );

const widestIndex = (glyphs: readonly Glyph[]) =>
  firstIndexBy(
    glyphs,
    (candidate, best) => glyphWidth(candidate) > glyphWidth(best)
  );

export const glyphReader = (settings: GlyphSettings) => {
  const {
    darkLuminance,
    glyphs: glyphsPerCaptcha,
    height: captchaHeight,
    minimumComponent,
    openingSize,
    width: captchaWidth,
  } = settings;

  const decodeDarkMask = (jpegBytes: Uint8Array) => {
    const { data, height, width } = jpeg.decode(jpegBytes, {
      formatAsRGBA: true,
      useTArray: true,
    });

    if (width !== captchaWidth || height !== captchaHeight) {
      return null;
    }

    return Uint8Array.from({ length: width * height }, (_, index) =>
      (pixelAt(data, index * 4) * 299 +
        pixelAt(data, index * 4 + 1) * 587 +
        pixelAt(data, index * 4 + 2) * 114) /
        1000 <
      darkLuminance
        ? 1
        : 0
    );
  };

  const isInside = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < captchaWidth && y < captchaHeight;

  const squareIsDark = (dark: Uint8Array, x: number, y: number) => {
    for (let dy = 0; dy < openingSize; dy += 1) {
      for (let dx = 0; dx < openingSize; dx += 1) {
        if (pixelAt(dark, (y + dy) * captchaWidth + x + dx) === 0) {
          return false;
        }
      }
    }

    return true;
  };

  const openStrokes = (dark: Uint8Array) => {
    const opened = new Uint8Array(captchaWidth * captchaHeight);

    for (let y = 0; y + openingSize <= captchaHeight; y += 1) {
      for (let x = 0; x + openingSize <= captchaWidth; x += 1) {
        if (squareIsDark(dark, x, y)) {
          for (let dy = 0; dy < openingSize; dy += 1) {
            opened.fill(
              1,
              (y + dy) * captchaWidth + x,
              (y + dy) * captchaWidth + x + openingSize
            );
          }
        }
      }
    }

    return opened;
  };

  const glyphOf = (pixels: readonly number[]): Glyph => {
    const xs = pixels.map((pixel) => pixel % captchaWidth);
    const ys = pixels.map((pixel) => Math.floor(pixel / captchaWidth));

    return {
      pixels,
      x0: Math.min(...xs),
      x1: Math.max(...xs),
      y0: Math.min(...ys),
      y1: Math.max(...ys),
    };
  };

  const neighbours = [-1, 0, 1].flatMap((dx) =>
    [-1, 0, 1].map((dy) => [dx, dy] as const)
  );

  const connectedComponents = (opened: Uint8Array) => {
    const seen = new Uint8Array(opened.length);
    const components: Glyph[] = [];

    for (let start = 0; start < opened.length; start += 1) {
      if (pixelAt(opened, start) === 1 && pixelAt(seen, start) === 0) {
        const pixels: number[] = [];
        const pending = [start];
        seen[start] = 1;

        for (
          let pixel = pending.pop();
          pixel !== undefined;
          pixel = pending.pop()
        ) {
          pixels.push(pixel);
          const x = pixel % captchaWidth;
          const y = Math.floor(pixel / captchaWidth);

          for (const [dx, dy] of neighbours) {
            const next = (y + dy) * captchaWidth + x + dx;

            if (
              isInside(x + dx, y + dy) &&
              pixelAt(opened, next) === 1 &&
              pixelAt(seen, next) === 0
            ) {
              seen[next] = 1;
              pending.push(next);
            }
          }
        }

        components.push(glyphOf(pixels));
      }
    }

    return components;
  };

  const merge = (left: Glyph, right: Glyph) =>
    glyphOf([...left.pixels, ...right.pixels]);

  const valleyCut = (glyph: Glyph) => {
    const columns = Array.from({ length: glyphWidth(glyph) }, () => 0);

    for (const pixel of glyph.pixels) {
      const column = (pixel % captchaWidth) - glyph.x0;
      columns[column] = (columns[column] ?? 0) + 1;
    }

    const middle = (columns.length - 1) / 2;
    let best = Math.round(middle);
    let bestScore = Number.POSITIVE_INFINITY;

    for (let column = 6; column < columns.length - 6; column += 1) {
      const score = (columns[column] ?? 0) + Math.abs(column - middle) * 0.35;

      if (score < bestScore) {
        bestScore = score;
        best = column;
      }
    }

    return glyph.x0 + best;
  };

  const splitAt = (glyph: Glyph, cut: number) => [
    glyphOf(glyph.pixels.filter((pixel) => pixel % captchaWidth < cut)),
    glyphOf(glyph.pixels.filter((pixel) => pixel % captchaWidth >= cut)),
  ];

  const mergeOverlapping = (glyphs: Glyph[]) => {
    for (let index = 0; index + 1 < glyphs.length; index += 1) {
      const left = glyphs[index];
      const right = glyphs[index + 1];

      if (left !== undefined && right !== undefined) {
        const overlap =
          Math.min(left.x1, right.x1) - Math.max(left.x0, right.x0) + 1;

        const fragment = Math.min(left.pixels.length, right.pixels.length) < 70;

        if (
          overlap >= 0.6 * Math.min(glyphWidth(left), glyphWidth(right)) ||
          (fragment && overlap >= -2)
        ) {
          return mergeOverlapping(
            glyphs.toSpliced(index, 2, merge(left, right))
          );
        }
      }
    }

    return glyphs;
  };

  const dropOrMergeSmallest = (glyphs: readonly Glyph[]): Glyph[] => {
    const index = smallestIndex(glyphs);
    const glyph = glyphs[index];
    const previous = glyphs[index - 1];
    const next = glyphs[index + 1];

    if (glyph === undefined) {
      return [...glyphs];
    }

    const left =
      previous === undefined
        ? Infinity
        : glyphCentre(glyph) - glyphCentre(previous);

    const right =
      next === undefined ? Infinity : glyphCentre(next) - glyphCentre(glyph);

    if (glyph.pixels.length >= 70 && Math.min(left, right) >= 22) {
      return glyphs.toSpliced(index, 1);
    }

    return left < right && previous !== undefined
      ? glyphs.toSpliced(index - 1, 2, merge(previous, glyph))
      : glyphs.toSpliced(index, 2, merge(glyph, next ?? glyph));
  };

  const segment = (opened: Uint8Array) => {
    const components = connectedComponents(opened).filter(
      (component) => component.pixels.length >= minimumComponent
    );

    const tall = components.filter(
      (component) => component.y1 - component.y0 >= 8
    );

    let glyphs = mergeOverlapping(
      components
        .filter(
          (component) =>
            component.y1 - component.y0 >= 8 ||
            tall.some(
              (stroke) =>
                Math.min(stroke.x1, component.x1) -
                  Math.max(stroke.x0, component.x0) >=
                  -2 && component.x1 - component.x0 < 30
            )
        )
        .toSorted((left, right) => left.x0 - right.x0)
    );

    while (glyphs.length > glyphsPerCaptcha) {
      glyphs = dropOrMergeSmallest(glyphs);
    }

    while (glyphs.length > 0 && glyphs.length < glyphsPerCaptcha) {
      const index = widestIndex(glyphs);
      const widest = glyphs[index];

      if (widest === undefined || glyphWidth(widest) < 16) {
        break;
      }

      glyphs = glyphs.toSpliced(
        index,
        1,
        ...splitAt(widest, valleyCut(widest))
      );
    }

    return glyphs;
  };

  const centredCanvas = (glyph: Glyph) => {
    const canvas = new Float32Array(glyphCanvas * glyphCanvas);
    let sumX = 0;
    let sumY = 0;

    for (const pixel of glyph.pixels) {
      sumX += pixel % captchaWidth;
      sumY += Math.floor(pixel / captchaWidth);
    }

    const centreX = sumX / glyph.pixels.length;
    const centreY = sumY / glyph.pixels.length;

    for (const pixel of glyph.pixels) {
      const x = Math.round((pixel % captchaWidth) - centreX + glyphCanvas / 2);

      const y = Math.round(
        Math.floor(pixel / captchaWidth) - centreY + glyphCanvas / 2
      );

      if (x >= 0 && y >= 0 && x < glyphCanvas && y < glyphCanvas) {
        canvas[y * glyphCanvas + x] = 1;
      }
    }

    return canvas;
  };

  const captchaGlyphs = (jpegBytes: Uint8Array) => {
    const dark = decodeDarkMask(jpegBytes);

    return dark === null ? [] : segment(openStrokes(dark)).map(centredCanvas);
  };

  return captchaGlyphs;
};
