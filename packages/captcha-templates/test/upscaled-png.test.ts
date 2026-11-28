import { crc32, inflateSync } from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import { TextCaptcha } from "@scwrap/domain";
import { Effect, Schema } from "effect";
import jpeg from "jpeg-js";

import { upscaleCaptcha } from "../src/index.js";

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const asciiDecoder = new TextDecoder("ascii");

interface Chunk {
  readonly type: string;
  readonly data: Uint8Array;
  readonly crc: number;
  readonly computedCrc: number;
}

const chunksOf = (png: Uint8Array) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: Chunk[] = [];
  let offset = pngSignature.length;

  while (offset < png.length) {
    const length = view.getUint32(offset);
    const typeAndData = png.subarray(offset + 4, offset + 8 + length);

    chunks.push({
      computedCrc: crc32(typeAndData),
      crc: view.getUint32(offset + 8 + length),
      data: typeAndData.subarray(4),
      type: asciiDecoder.decode(typeAndData.subarray(0, 4)),
    });

    offset += 12 + length;
  }

  return chunks;
};

const paeth = (left: number, up: number, upLeft: number) => {
  const estimate = left + up - upLeft;
  const fromLeft = Math.abs(estimate - left);
  const fromUp = Math.abs(estimate - up);
  const fromUpLeft = Math.abs(estimate - upLeft);

  if (fromLeft <= fromUp && fromLeft <= fromUpLeft) {
    return left;
  }

  return fromUp <= fromUpLeft ? up : upLeft;
};

const unfilteredRgb = (
  scanlines: Uint8Array,
  width: number,
  height: number
) => {
  const stride = width * 3;
  const pixels = new Uint8Array(stride * height);
  const filters: number[] = [];

  for (let row = 0; row < height; row += 1) {
    const filter = scanlines[row * (stride + 1)] ?? -1;

    filters.push(filter);

    for (let index = 0; index < stride; index += 1) {
      const left = index >= 3 ? (pixels[row * stride + index - 3] ?? 0) : 0;
      const up = row > 0 ? (pixels[(row - 1) * stride + index] ?? 0) : 0;

      const upLeft =
        row > 0 && index >= 3
          ? (pixels[(row - 1) * stride + index - 3] ?? 0)
          : 0;

      const predictors = [
        0,
        left,
        up,
        Math.floor((left + up) / 2),
        paeth(left, up, upLeft),
      ];

      pixels[row * stride + index] =
        ((scanlines[row * (stride + 1) + 1 + index] ?? 0) +
          (predictors[filter] ?? 0)) %
        256;
    }
  }

  return { filters, pixels };
};

const pixelAt = (rgb: Uint8Array, width: number, x: number, y: number) => [
  ...rgb.subarray((y * width + x) * 3, (y * width + x) * 3 + 3),
];

const cornersOf = (rgb: Uint8Array, width: number, height: number) => [
  pixelAt(rgb, width, 0, 0),
  pixelAt(rgb, width, width - 1, 0),
  pixelAt(rgb, width, 0, height - 1),
  pixelAt(rgb, width, width - 1, height - 1),
];

const channelRange = (rgb: Uint8Array, channel: number) => {
  const values = rgb.filter((_, index) => index % 3 === channel);

  return { maximum: Math.max(...values), minimum: Math.min(...values) };
};

const outsideRange = (rgb: Uint8Array, source: Uint8Array) =>
  [0, 1, 2].flatMap((channel) => {
    const { maximum, minimum } = channelRange(source, channel);

    const outliers = rgb.filter(
      (value, index) =>
        index % 3 === channel && (value < minimum || value > maximum)
    );

    return outliers.length === 0
      ? []
      : [{ channel, outliers: outliers.length }];
  });

describe("upscaleCaptcha", () => {
  it.effect.prop(
    "turns JPEG captchas into an upscaled, valid RGB PNG that keeps the corner pixels and the source's colour range",
    {
      factor: Schema.NullOr(between(2, 8)),
      height: between(1, 20),
      palette: Schema.Array(between(0, 255)).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(48)
      ),
      width: between(1, 20),
    },
    ({ factor, height, palette, width }) =>
      Effect.gen(function* upscaledPng() {
        const rgba = Uint8Array.from({ length: width * height * 4 }, (_, i) =>
          i % 4 === 3
            ? 255
            : (palette[(i - Math.floor(i / 4)) % palette.length] ?? 0)
        );

        const encoded = Uint8Array.from(
          jpeg.encode({ data: rgba, height, width }, 90).data
        );

        const source = jpeg.decode(encoded, {
          formatAsRGBA: false,
          useTArray: true,
        });

        const upscaled = yield* upscaleCaptcha(factor ?? 4)(
          new TextCaptcha({
            image: encoded,
            length: 1,
            mediaType: "image/jpeg",
          })
        );

        expect({
          length: upscaled.length,
          mediaType: upscaled.mediaType,
        }).toStrictEqual({ length: 1, mediaType: "image/png" });

        const png = upscaled.image;

        const chunks = chunksOf(png);
        const header = chunks[0]?.data ?? new Uint8Array();
        const headerView = new DataView(header.buffer, header.byteOffset, 13);
        const upscaledWidth = source.width * (factor ?? 4);
        const upscaledHeight = source.height * (factor ?? 4);

        expect([...png.subarray(0, 8)]).toStrictEqual(pngSignature);

        expect(chunks.map(({ crc, type }) => ({ crc, type }))).toStrictEqual(
          chunks.map(({ computedCrc, type }) => ({ crc: computedCrc, type }))
        );

        expect(chunks.map(({ type }) => type)).toStrictEqual([
          "IHDR",
          ...chunks.slice(1, -1).map(() => "IDAT"),
          "IEND",
        ]);

        expect(chunks.length).toBeGreaterThanOrEqual(3);
        expect(chunks.at(-1)?.data.length).toBe(0);

        expect({
          height: headerView.getUint32(4),
          layout: [...header.subarray(8, 13)],
          width: headerView.getUint32(0),
        }).toStrictEqual({
          height: upscaledHeight,
          layout: [8, 2, 0, 0, 0],
          width: upscaledWidth,
        });

        const scanlines = inflateSync(
          Buffer.concat(
            chunks.filter(({ type }) => type === "IDAT").map(({ data }) => data)
          )
        );

        expect(scanlines.length).toBe((upscaledWidth * 3 + 1) * upscaledHeight);

        const { filters, pixels } = unfilteredRgb(
          scanlines,
          upscaledWidth,
          upscaledHeight
        );

        expect(filters.every((filter) => filter >= 0 && filter <= 4)).toBe(
          true
        );

        expect(cornersOf(pixels, upscaledWidth, upscaledHeight)).toStrictEqual(
          cornersOf(source.data, source.width, source.height)
        );

        expect(outsideRange(pixels, source.data)).toStrictEqual([]);
      })
  );

  it.effect.prop(
    "reports JPEG bytes it cannot decode as unreadable",
    {
      bytes: Schema.Array(between(0, 255)).check(Schema.isMaxLength(256)),
    },
    ({ bytes }) =>
      Effect.gen(function* undecodableJpeg() {
        const failure = yield* Effect.flip(
          upscaleCaptcha(4)(
            new TextCaptcha({
              image: Uint8Array.from(bytes),
              length: 1,
              mediaType: "image/jpeg",
            })
          )
        );

        expect(failure.reason).toContain("JPEG decoding failed");
      })
  );
});
