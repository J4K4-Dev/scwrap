import { describe, expect, it } from "@effect/vitest";
import { TextCaptcha } from "@scwrap/domain";
import { Arbitrary, Effect, Schema } from "effect";
import jpegJs from "jpeg-js";

import { makeTemplateTextSolver, trainGlyphModel } from "../src/index.js";

const font = new Map(
  Object.entries({
    A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    C: ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
    E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
    K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
    M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
    P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
    X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  })
);

const letters = [...font.keys()];

const width = 180;

const height = 50;

const settings = {
  darkLuminance: 130,
  distinctLetters: true,
  glyphs: 4,
  height,
  minimumComponent: 25,
  openingSize: 3,
  width,
};

const Jitter = Schema.Int.check(Schema.isBetween({ maximum: 3, minimum: -3 }));

const Rendering = Schema.Struct({
  jitters: Schema.Tuple([Jitter, Jitter, Jitter, Jitter]),
  lineOffsets: Schema.Tuple([Jitter, Jitter]),
  order: Schema.Tuple([
    Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 0 })),
    Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 0 })),
    Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 0 })),
    Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 0 })),
  ]),
});

type RenderingType = typeof Rendering.Type;

const wordOf = ({ order }: RenderingType) => {
  const pool = [...letters];

  return order
    .map((pick) => pool.splice(pick % pool.length, 1)[0] ?? "A")
    .join("");
};

const render = (rendering: RenderingType) => {
  const pixels = new Uint8Array(width * height * 4).fill(210);

  const paint = (x: number, y: number) => {
    if (x >= 0 && y >= 0 && x < width && y < height) {
      pixels.fill(60, (y * width + x) * 4, (y * width + x) * 4 + 3);
    }
  };

  const word = wordOf(rendering);

  for (let position = 0; position < word.length; position += 1) {
    const glyph = font.get(word.charAt(position)) ?? [];
    const left = 18 + position * 38 + (rendering.jitters[position] ?? 0);
    const top = 10 + (rendering.jitters[(position + 1) % 4] ?? 0);

    for (const [row, bits] of glyph.entries()) {
      for (let column = 0; column < bits.length; column += 1) {
        if (bits.charAt(column) === "1") {
          for (let dy = 0; dy < 4; dy += 1) {
            for (let dx = 0; dx < 4; dx += 1) {
              paint(left + column * 4 + dx, top + row * 4 + dy);
            }
          }
        }
      }
    }
  }

  for (const offset of rendering.lineOffsets) {
    for (let x = 0; x < width; x += 1) {
      paint(x, Math.round(20 + offset * 3 + x * 0.08));
    }
  }

  return jpegJs.encode({ data: pixels, height, width }, 90).data;
};

const captchaOf = (image: Uint8Array) =>
  new TextCaptcha({ image, length: 4, mediaType: "image/jpeg" });

const jitterOf = (seed: number) => (seed % 7) - 3;

const trainingSet: readonly RenderingType[] = Array.from(
  { length: 40 },
  (_, index) => ({
    jitters: [
      jitterOf(index),
      jitterOf(index * 3 + 1),
      jitterOf(index * 5 + 2),
      jitterOf(index * 2 + 3),
    ],
    lineOffsets: [jitterOf(index * 4), jitterOf(index * 6 + 5)],
    order: [
      index % 10,
      (index * 3 + 1) % 10,
      (index * 7 + 2) % 10,
      (index + 5) % 10,
    ],
  })
);

const model = trainGlyphModel(
  settings,
  trainingSet.map((rendering) => ({
    answer: wordOf(rendering),
    jpeg: render(rendering),
  }))
);

const solver = makeTemplateTextSolver(model, "synthetic");

describe("template text solver", () => {
  it.effect.prop(
    "reads synthetic fixed-font captchas it was not trained on after training on others",
    { rendering: Arbitrary.schema(Rendering) },
    ({ rendering }) =>
      Effect.gen(function* syntheticReading() {
        const reading = yield* solver.read(captchaOf(render(rendering)));

        expect(reading.text).toBe(wordOf(rendering));
        expect(reading.solver).toBe("synthetic");
        expect(reading.confidence).toBeGreaterThan(0);
        expect(reading.confidence).toBeLessThanOrEqual(1);
      }),
    { arbitrary: { runs: 25 }, timeout: 30_000 }
  );

  it.effect.prop(
    "reports bytes that are not a captcha as unreadable instead of crashing",
    {
      bytes: Arbitrary.schema(
        Schema.Array(
          Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: 0 }))
        ).check(Schema.isMaxLength(2048))
      ),
      jpegHeader: Arbitrary.schema(Schema.Boolean),
    },
    ({ bytes, jpegHeader }) =>
      Effect.gen(function* unreadableBytes() {
        const image = Uint8Array.from(
          jpegHeader ? [0xff, 0xd8, 0xff, 0xe0, ...bytes] : bytes
        );

        const outcome = yield* Effect.match(solver.read(captchaOf(image)), {
          onFailure: (failure) => failure._tag,
          onSuccess: ({ text }) => `read ${text}`,
        });

        expect(outcome).toBe("CaptchaUnreadable");
      })
  );

  it.effect.each([
    {
      captcha: captchaOf(
        jpegJs.encode(
          { data: new Uint8Array(width * height * 4).fill(220), height, width },
          90
        ).data
      ),
      label: "a blank captcha-sized image",
    },
    {
      captcha: captchaOf(
        jpegJs.encode(
          {
            data: new Uint8Array(100 * 30 * 4).fill(220),
            height: 30,
            width: 100,
          },
          90
        ).data
      ),
      label: "a JPEG of the wrong size",
    },
    {
      captcha: new TextCaptcha({
        image: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        length: 4,
        mediaType: "image/png",
      }),
      label: "a PNG",
    },
  ])("reports $label as unreadable", ({ captcha }) =>
    Effect.gen(function* unsupportedImage() {
      const outcome = yield* Effect.match(solver.read(captcha), {
        onFailure: (failure) => failure._tag,
        onSuccess: ({ text }) => `read ${text}`,
      });

      expect(outcome).toBe("CaptchaUnreadable");
    })
  );
});
