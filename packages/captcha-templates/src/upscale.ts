import { CaptchaUnreadable, TextCaptcha } from "@scwrap/domain";
import { Effect } from "effect";
import jpeg from "jpeg-js";

import { encodeRgbPng } from "./png.js";

const solver = "upscale";

interface Sample {
  readonly low: number;
  readonly high: number;
  readonly weight: number;
}

const samplesAlong = (size: number, factor: number): readonly Sample[] =>
  Array.from({ length: size * factor }, (_, target) => {
    const exact = Math.min(
      size - 1,
      Math.max(0, (target + 0.5) / factor - 0.5)
    );

    const low = Math.floor(exact);

    return { high: Math.min(size - 1, low + 1), low, weight: exact - low };
  });

const bilinear = (
  source: { readonly data: Uint8Array; readonly width: number },
  rows: readonly Sample[],
  columns: readonly Sample[]
) => {
  const pixels = new Uint8Array(rows.length * columns.length * 3);

  const at = (row: number, column: number, channel: number) =>
    source.data[(row * source.width + column) * 3 + channel] ?? 0;

  for (const [y, row] of rows.entries()) {
    for (const [x, column] of columns.entries()) {
      for (let channel = 0; channel < 3; channel += 1) {
        const top =
          at(row.low, column.low, channel) * (1 - column.weight) +
          at(row.low, column.high, channel) * column.weight;

        const bottom =
          at(row.high, column.low, channel) * (1 - column.weight) +
          at(row.high, column.high, channel) * column.weight;

        pixels[(y * columns.length + x) * 3 + channel] = Math.round(
          top * (1 - row.weight) + bottom * row.weight
        );
      }
    }
  }

  return pixels;
};

export const upscaleCaptcha =
  (factor: number) =>
  (captcha: TextCaptcha): Effect.Effect<TextCaptcha, CaptchaUnreadable> => {
    if (!Number.isInteger(factor) || factor < 1) {
      return Effect.die(
        new RangeError(`Upscale factor must be a positive integer: ${factor}`)
      );
    }

    if (factor === 1 || captcha.mediaType !== "image/jpeg") {
      return Effect.succeed(captcha);
    }

    return Effect.try({
      catch: (cause) =>
        new CaptchaUnreadable({
          reason: `JPEG decoding failed: ${String(cause)}`,
          solver,
        }),
      try: () =>
        jpeg.decode(captcha.image, { formatAsRGBA: false, useTArray: true }),
    }).pipe(
      Effect.flatMap((source) =>
        encodeRgbPng(
          bilinear(
            source,
            samplesAlong(source.height, factor),
            samplesAlong(source.width, factor)
          ),
          source.width * factor,
          source.height * factor
        ).pipe(
          Effect.mapError(
            (failure) =>
              new CaptchaUnreadable({
                reason: `PNG encoding failed: ${String(failure.cause)}`,
                solver,
              })
          )
        )
      ),
      Effect.map(
        (png) =>
          new TextCaptcha({
            ...(captcha.alphabet === undefined
              ? undefined
              : { alphabet: captcha.alphabet }),
            ...(captcha.length === undefined
              ? undefined
              : { length: captcha.length }),
            image: png,
            mediaType: "image/png",
          })
      )
    );
  };
