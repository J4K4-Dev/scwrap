import { writeFile } from "node:fs/promises";
import path from "node:path";

import { buildToolchainArchive } from "@scwrap/instance/stack";
import { Effect } from "effect";
import { Digest } from "effect/crypto";

const [out, tag] = process.argv.slice(2);

if (out === undefined || tag === undefined) {
  process.stderr.write(
    "Usage: node scripts/toolchain.ts <out-dir> <release-tag>\n"
  );
  process.exit(2);
}

const { archive, digest, sha256 } = await Effect.runPromise(
  buildToolchainArchive().pipe(Effect.provide(Digest.layerWebCrypto))
);

await writeFile(path.join(out, "toolchain.tgz"), archive);

await writeFile(
  new URL("../dist/toolchain.json", import.meta.url),
  JSON.stringify({
    digest,
    sha256,
    url: `https://github.com/J4K4-Dev/scwrap/releases/download/${tag}/toolchain.tgz`,
  })
);

process.stdout.write(
  `toolchain ${digest}: ${archive.byteLength} bytes, sha256 ${sha256}\n`
);
