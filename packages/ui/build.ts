import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Path } from "effect";
import { build } from "esbuild";

const bundle = (entry: string) =>
  Effect.tryPromise(
    // oxlint-disable-next-line typescript/promise-function-async -- esbuild is the native asynchronous build boundary.
    () =>
      build({
        bundle: true,
        conditions: ["production"],
        entryPoints: [entry],
        format: "esm",
        minify: true,
        platform: "browser",
        target: "es2022",
        write: false,
      })
  ).pipe(Effect.map((result) => result.outputFiles[0]?.text ?? ""));

const program = Effect.gen(function* program() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const here = (file: string) => path.join(import.meta.dirname, file);

  const assets = {
    "app.css": yield* fs.readFileString(here("public/app.css")),
    "app.js": yield* bundle(here("src/client/main.ts")),
    "index.html": yield* fs.readFileString(here("public/index.html")),
  };

  yield* fs.writeFileString(
    here("src/assets.ts"),
    `export const assets: Readonly<Record<string, string>> = ${JSON.stringify(assets)};\n`
  );

  if (!process.argv.includes("--assets")) {
    yield* fs.makeDirectory(here("dist"), { recursive: true });
    yield* fs.writeFileString(
      here("dist/worker.mjs"),
      yield* bundle(here("src/worker.ts"))
    );
  }
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
