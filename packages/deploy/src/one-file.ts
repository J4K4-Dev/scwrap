import { Config, Effect, FileSystem, Path, Schema, Stream } from "effect";
import { SecureRandom } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "esbuild";

import tsconfig from "./one-file-tsconfig.json" with { type: "json" };
import { DeploymentFailure, effectVersion } from "./protocol.js";

const sdks = [
  "ai-cloudflare",
  "browser",
  "captcha-templates",
  "client",
  "deploy",
  "domain",
  "platform-apify",
] as const;

const toolchainPins = {
  "@effect/tsgo": "0.74.1",
  typescript: "7.0.2",
};

const allowedImport = new RegExp(
  `^(?:effect|@scwrap/(?:${sdks.join("|")}))(?:/.+)?$`,
  "u"
);

export const Release = Schema.Struct({
  id: Schema.NonEmptyString,
  module: Schema.NonEmptyString,
  revision: Schema.NonEmptyString,
});

const failure = (reason: string) => new DeploymentFailure({ reason });

const run = Effect.fn("OneFile.run")(
  function* run(command: string, args: readonly string[], cwd: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, { cwd })
    );

    const output = yield* handle.all.pipe(Stream.decodeText, Stream.mkString);

    return { exitCode: yield* handle.exitCode, output };
  },
  Effect.scoped,
  Effect.mapError((cause) => failure(cause.message))
);

const cliVersion = Effect.fn("OneFile.cliVersion")(function* cliVersion() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return yield* fs
    .readFileString(
      yield* path.fromFileUrl(new URL("../package.json", import.meta.url))
    )
    .pipe(
      Effect.flatMap(
        Schema.decodeEffect(
          Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
        )
      ),
      Effect.map(({ version }) => version)
    );
});

const cacheDirectory = Config.String("XDG_CACHE_HOME").pipe(
  Config.orElse(() =>
    Config.String("HOME").pipe(Config.map((home) => `${home}/.cache`))
  )
);

const install = Effect.fn("OneFile.install")(function* install(
  directory: string,
  version: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* fs.writeFileString(
    path.join(directory, "package.json"),
    JSON.stringify({
      dependencies: {
        ...Object.fromEntries(sdks.map((sdk) => [`@scwrap/${sdk}`, version])),
        ...toolchainPins,
        effect: effectVersion,
      },
      overrides: {
        "@effect/platform-node-shared": effectVersion,
        "playwright-core": "1.65.2",
      },
      private: true,
      type: "module",
    })
  );

  for (const [command, args] of [
    [
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--loglevel=error",
      ],
    ],
    [path.join(directory, "node_modules", ".bin", "effect-tsgo"), ["patch"]],
  ] as const) {
    const { exitCode, output } = yield* run(command, args, directory);

    if (exitCode !== 0) {
      return yield* failure(
        `Installing the one-file toolchain failed: ${output.slice(-2000)}`
      );
    }
  }

  return yield* Effect.void;
});

const toolchain = Effect.fn("OneFile.toolchain")(function* toolchain() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const secureRandom = yield* SecureRandom.SecureRandom;
  const version = yield* cliVersion();
  const parent = path.join(yield* cacheDirectory, "scwrap", "toolchain");
  const directory = path.join(parent, version);

  if (yield* fs.exists(directory)) {
    return directory;
  }

  yield* fs.makeDirectory(parent, { recursive: true });
  const staging = `${directory}.${yield* secureRandom.uuidV4()}`;

  yield* fs.makeDirectory(staging);
  yield* Effect.logInfo(
    `Installing the one-file toolchain for @scwrap ${version} in ${directory}`
  );
  yield* install(staging, version).pipe(
    Effect.onError(() =>
      fs.remove(staging, { recursive: true }).pipe(Effect.ignore)
    )
  );
  yield* fs
    .rename(staging, directory)
    .pipe(Effect.catch(() => fs.remove(staging, { recursive: true })));

  if (!(yield* fs.exists(directory))) {
    return yield* failure(`Cannot create ${directory}`);
  }

  return directory;
});

const importsOf = Effect.fn("OneFile.importsOf")(function* importsOf(
  file: string
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const contents = yield* fs.readFileString(file);
  const seen = new Set<string>();

  yield* Effect.tryPromise({
    catch: (cause) => failure(`Cannot read ${file}: ${String(cause)}`),
    try: build.bind(undefined, {
      bundle: true,
      logLevel: "silent",
      platform: "neutral",
      plugins: [
        {
          name: "scwrap-one-file-imports",
          setup: (builder) => {
            builder.onResolve({ filter: /.*/u }, ({ path: specifier }) => {
              seen.add(specifier);

              return { external: true, path: specifier };
            });
          },
        },
      ],
      stdin: {
        contents,
        loader: "ts",
        resolveDir: path.dirname(path.resolve(file)),
        sourcefile: file,
      },
      write: false,
    }),
  });

  return [...seen];
});

const stage = Effect.fn("OneFile.stage")(function* stage(file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const refused = (yield* importsOf(file)).filter(
    (specifier) => !allowedImport.test(specifier)
  );

  if (refused.length > 0) {
    return yield* failure(
      `${file} imports ${refused.join(", ")}. A one-file Scraper imports only effect and the @scwrap SDKs (${sdks.map((sdk) => `@scwrap/${sdk}`).join(", ")}). Put a Scraper with other imports in a project (https://scwrap.dev/getting-started/installation).`
    );
  }

  const directory = yield* fs.makeTempDirectoryScoped({
    directory: yield* toolchain(),
    prefix: "check-",
  });

  const name = path.basename(file);

  yield* fs.copyFile(file, path.join(directory, name));
  yield* fs.writeFileString(
    path.join(directory, "tsconfig.json"),
    JSON.stringify({ ...tsconfig, include: [name] })
  );

  return { directory, module: path.join(directory, name), name };
});

const typecheck = Effect.fn("OneFile.typecheck")(function* typecheck(
  file: string,
  staged: { readonly directory: string; readonly name: string }
) {
  const path = yield* Path.Path;

  const { exitCode, output } = yield* run(
    path.join(staged.directory, "..", "node_modules", ".bin", "tsc"),
    ["-p", "tsconfig.json", "--pretty", "false"],
    staged.directory
  );

  if (exitCode !== 0) {
    return yield* failure(
      `${file} does not typecheck:\n${output
        .replaceAll(`${staged.name}(`, `${file}(`)
        .trimEnd()}`
    );
  }

  return yield* Effect.void;
});

export const checkFile = Effect.fn("OneFile.check")(function* checkFile(
  file: string
) {
  const staged = yield* stage(file);

  yield* typecheck(file, staged);

  return staged;
});

export const loadRelease = Effect.fn("OneFile.loadRelease")(
  function* loadRelease(file: string) {
    const path = yield* Path.Path;
    const staged = yield* checkFile(file);
    const url = yield* path.toFileUrl(staged.module);

    const module: unknown = yield* Effect.tryPromise({
      catch: (cause) => failure(`Cannot import ${file}: ${String(cause)}`),
      // oxlint-disable-next-line typescript/promise-function-async, anti-slop/no-unknown-returns -- Dynamic import is a Promise I/O boundary; the default export is decoded immediately below.
      try: (): Promise<unknown> => import(url.href),
    });

    return yield* Schema.decodeUnknownEffect(
      Schema.Struct({ default: Release })
    )(module).pipe(
      Effect.mapError(() =>
        failure(
          `${file} must export one Release as its default export: export default Deployment.worker({ ... })`
        )
      ),
      Effect.map((loaded) => loaded.default)
    );
  }
);
