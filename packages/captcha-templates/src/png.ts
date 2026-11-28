import { Effect } from "effect";

const signature = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;

  for (let bit = 0; bit < 8; bit += 1) {
    // oxlint-disable-next-line no-bitwise -- PNG chunk CRCs are the bitwise CRC-32 of ISO 3309.
    crc = crc & 1 ? 0xed_b8_83_20 ^ (crc >>> 1) : crc >>> 1;
  }

  return crc;
});

const crc32 = (bytes: Uint8Array) => {
  let crc = 0xff_ff_ff_ff;

  for (const byte of bytes) {
    // oxlint-disable-next-line no-bitwise -- PNG chunk CRCs are the bitwise CRC-32 of ISO 3309.
    crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }

  // oxlint-disable-next-line no-bitwise -- PNG chunk CRCs are the bitwise CRC-32 of ISO 3309.
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
};

const chunk = (type: string, data: Uint8Array) => {
  const bytes = new Uint8Array(12 + data.length);
  const view = new DataView(bytes.buffer);

  view.setUint32(0, data.length);
  bytes.set(new TextEncoder().encode(type), 4);
  bytes.set(data, 8);
  view.setUint32(8 + data.length, crc32(bytes.subarray(4, 8 + data.length)));

  return bytes;
};

const header = (width: number, height: number) => {
  const bytes = new Uint8Array(13);
  const view = new DataView(bytes.buffer);

  view.setUint32(0, width);
  view.setUint32(4, height);
  bytes.set([8, 2, 0, 0, 0], 8);

  return bytes;
};

const scanlines = (rgb: Uint8Array, width: number, height: number) => {
  const stride = width * 3;
  const lines = new Uint8Array((stride + 1) * height);

  for (let row = 0; row < height; row += 1) {
    lines.set(
      rgb.subarray(row * stride, (row + 1) * stride),
      row * (stride + 1) + 1
    );
  }

  return lines;
};

const deflate = (raw: Uint8Array<ArrayBuffer>) =>
  Effect.map(
    Effect.tryPromise(
      // oxlint-disable-next-line typescript/promise-function-async -- CompressionStream exposes a Promise API; Effect owns execution.
      () =>
        new Response(
          new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))
        ).arrayBuffer()
    ),
    (compressed) => new Uint8Array(compressed)
  );

export const encodeRgbPng = (rgb: Uint8Array, width: number, height: number) =>
  Effect.map(deflate(scanlines(rgb, width, height)), (compressed) => {
    const parts = [
      signature,
      chunk("IHDR", header(width, height)),
      chunk("IDAT", compressed),
      chunk("IEND", new Uint8Array()),
    ];

    const png = new Uint8Array(
      parts.reduce((total, part) => total + part.length, 0)
    );

    let offset = 0;

    for (const part of parts) {
      png.set(part, offset);
      offset += part.length;
    }

    return png;
  });
