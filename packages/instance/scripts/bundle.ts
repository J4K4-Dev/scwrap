import { copyFile, readFile, writeFile } from "node:fs/promises";

import { platformFromSource } from "@scwrap/instance/stack";
import { Effect } from "effect";
import { Digest } from "effect/crypto";
import { build } from "esbuild";

const dist = new URL("../dist/", import.meta.url);

const separate = new Set([
  "./instance-build-box.js",
  "./instance-build-checker.js",
  "./instance-builder.js",
]);

await build({
  bundle: true,
  entryPoints: [new URL("../src/index.ts", import.meta.url).pathname],
  format: "esm",
  outfile: new URL("index.js", dist).pathname,
  platform: "node",
  plugins: [
    {
      name: "externals",
      setup(context) {
        context.onResolve({ filter: /.*/u }, ({ kind, path }) => {
          const bare = !path.startsWith(".") && !path.startsWith("/");

          const external =
            kind !== "entry-point" &&
            (separate.has(path) ||
              (bare && !path.startsWith("@scwrap/platform-cloudflare")));

          return external ? { external, path } : null;
        });
      },
    },
  ],
  sourcemap: true,
  target: "es2023",
});

const [platform, controller] = await Effect.runPromise(
  Effect.all([platformFromSource.platform, platformFromSource.controller]).pipe(
    Effect.provide(Digest.layerWebCrypto)
  )
);

await writeFile(
  new URL("platform.json", dist),
  JSON.stringify({ controller, platform })
);

await copyFile(
  new URL(import.meta.resolve("@scwrap/ui/worker")),
  new URL("dashboard.mjs", dist)
);

const written = await readFile(new URL("platform.json", dist));

process.stdout.write(
  `Wrote dist/index.js and dist/platform.json (${written.byteLength} bytes)\n`
);
