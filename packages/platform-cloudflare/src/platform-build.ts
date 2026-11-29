// @effect-diagnostics nodeBuiltinImport:off -- The platform builder runs in Node, never in scraper execution bundles.
import { createRequire } from "node:module";

import { NodeServices } from "@effect/platform-node";
import { buildSharedModule, sharedImports } from "@scwrap/deploy/client";
import { digest as textDigest } from "@scwrap/deploy/protocol";
import { Crypto, Effect, FileSystem, Path, Schema } from "effect";
import { Base64, Hex } from "effect/encoding";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "esbuild";
import type { BuildOptions } from "esbuild";

import { controllerEntry } from "./controller-entry.js";
import { runtimeEntry } from "./runtime-entry.js";
import { sandboxEntry } from "./sandbox-entry.js";

export class PlatformBuildError extends Schema.TaggedError<PlatformBuildError>()(
  "PlatformBuildError",
  {
    cause: Schema.Defect(),
  }
) {}

const bundle = (options: BuildOptions) =>
  Effect.tryPromise({
    catch: (cause) => new PlatformBuildError({ cause }),
    // oxlint-disable-next-line typescript/promise-function-async -- esbuild is the native asynchronous build boundary.
    try: () =>
      build({
        bundle: true,
        format: "esm",
        minify: true,
        target: "es2022",
        write: false,
        ...options,
      }),
  }).pipe(
    Effect.flatMap((result) => {
      const output = result.outputFiles?.[0];

      return output === undefined
        ? Effect.fail(
            new PlatformBuildError({ cause: "Build emitted no module" })
          )
        : Effect.succeed(output.text);
    })
  );

export const buildPlatform = Effect.fn("Platform.build")(
  function* buildPlatform() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const source = yield* path.fromFileUrl(new URL(import.meta.url));
    const sourceDirectory = path.dirname(source);
    const directory = yield* fs.makeTempDirectoryScoped();

    const runner = yield* bundle({
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
      entryPoints: [path.join(sourceDirectory, "runner-server.js")],
      external: ["effect", "effect/*"],
      platform: "node",
    });

    yield* fs.writeFileString(path.join(directory, "runner.mjs"), runner);
    const require = createRequire(import.meta.url);

    const playwright = require.resolve("playwright/package.json");

    const packages = {
      effect: require.resolve("effect/package.json"),
      "effect-playwright": require.resolve("effect-playwright/package.json"),
      playwright,
      "playwright-core": createRequire(playwright).resolve(
        "playwright-core/package.json"
      ),
    };

    for (const [name, manifest] of Object.entries(packages)) {
      const root = path.dirname(manifest);
      yield* fs.copy(root, path.join(directory, "node_modules", name));
    }

    const archive = path.join(directory, "runtime.tar.gz");
    yield* spawner
      .exitCode(
        ChildProcess.make("tar", [
          "--sort=name",
          "--mtime=@0",
          "--owner=0",
          "--group=0",
          "--numeric-owner",
          "-czf",
          archive,
          "-C",
          directory,
          "runner.mjs",
          "node_modules",
        ])
      )
      .pipe(
        Effect.flatMap((code) =>
          code === 0
            ? Effect.void
            : Effect.fail(
                new PlatformBuildError({ cause: `tar exited ${code}` })
              )
        )
      );
    const bytes = yield* fs.readFile(archive);
    const content = Base64.encode(bytes);

    const runtimeDigest = Hex.encode(
      yield* (yield* Crypto.Crypto).digest("SHA-256", bytes)
    );

    const relay = yield* bundle({
      platform: "node",
      stdin: {
        contents:
          'import { relayServer } from "./proxy-relay.js"; relayServer().listen(8080);',
        loader: "js",
        resolveDir: sourceDirectory,
      },
    });

    const relayDigest = Hex.encode(
      yield* (yield* Crypto.Crypto).digest(
        "SHA-256",
        new TextEncoder().encode(relay)
      )
    );

    const shared = yield* buildSharedModule();

    const sandbox = yield* bundle({
      external: ["cloudflare:workers", "./release.mjs", "scwrap-sdk.mjs"],
      platform: "browser",
      plugins: [sharedImports],
      stdin: {
        contents: sandboxEntry,
        loader: "js",
        resolveDir: sourceDirectory,
      },
    });

    const main = yield* bundle({
      define: {
        __PROXY_RELAY_DIGEST__: JSON.stringify(relayDigest),
        __PROXY_RELAY_SOURCE__: JSON.stringify(relay),
        __RUNTIME_DIGEST__: JSON.stringify(runtimeDigest),
        __SANDBOX_SOURCE__: JSON.stringify(sandbox),
        __SHARED_SDK_DIGEST__: JSON.stringify(
          yield* textDigest(shared.content)
        ),
      },
      external: [
        "cloudflare:workers",
        "installed-releases.mjs",
        "scwrap-sdk.mjs",
      ],
      platform: "browser",
      plugins: [sharedImports],
      stdin: {
        contents: runtimeEntry,
        loader: "js",
        resolveDir: sourceDirectory,
      },
    });

    return {
      assets: [{ content, digest: runtimeDigest }],
      metadata: {
        compatibility_date: "2026-11-12",
        compatibility_flags: ["nodejs_compat"],
        main_module: "main.mjs",
        migrations: [{ new_sqlite_classes: ["ProxyRelay"], tag: "v2" }],
      },
      modules: [{ content: main, name: "main.mjs" }, shared],
    };
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  Effect.mapError((cause) => new PlatformBuildError({ cause }))
);

export const buildController = Effect.fn("Controller.build")(
  function* buildController() {
    const path = yield* Path.Path;
    const source = yield* path.fromFileUrl(new URL(import.meta.url));

    const content = yield* bundle({
      external: ["cloudflare:workers"],
      platform: "browser",
      stdin: {
        contents: controllerEntry,
        loader: "js",
        resolveDir: path.dirname(source),
      },
    });

    const digest = Hex.encode(
      yield* (yield* Crypto.Crypto).digest(
        "SHA-256",
        new TextEncoder().encode(content)
      )
    );

    return { content, digest };
  },
  Effect.provide(NodeServices.layer),
  Effect.mapError((cause) => new PlatformBuildError({ cause }))
);
