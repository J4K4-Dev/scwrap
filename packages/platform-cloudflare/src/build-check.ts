import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { bundleRelease } from "@scwrap/deploy/client";
import {
  allowedBuildImport,
  buildSdks,
  curatedBuildPackages,
} from "@scwrap/deploy/protocol";
import {
  Clock,
  Console,
  Effect,
  FileSystem,
  Path,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { build } from "esbuild";

class SourceRejected extends Schema.TaggedError<SourceRejected>()(
  "SourceRejected",
  { diagnostics: Schema.String }
) {}

const CheckResult = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  diagnostics: Schema.String,
  ok: Schema.Boolean,
});

const Tsconfig = Schema.Record(Schema.String, Schema.Json);

const Files = Schema.Record(Schema.String, Schema.String);

const timed = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  report: (value: A) => string
) =>
  Effect.gen(function* measure() {
    const started = yield* Clock.currentTimeMillis;
    const value = yield* effect;
    const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;

    yield* Console.error(`${report(value)} in ${seconds.toFixed(1)}s`);

    return value;
  });

const checkImports = Effect.fn("BuildCheck.imports")(function* checkImports(
  directory: string,
  entryPoints: readonly string[]
) {
  const path = yield* Path.Path;
  const bare = new Set<string>();
  const escaping = new Set<string>();

  yield* Effect.tryPromise({
    catch: (error) => new SourceRejected({ diagnostics: String(error) }),
    try: build.bind(undefined, {
      bundle: true,
      entryPoints: [...entryPoints],
      logLevel: "silent",
      outdir: path.join(directory, ".imports"),
      platform: "neutral",
      plugins: [
        {
          name: "scwrap-build-imports",
          setup: (builder) => {
            builder.onResolve(
              { filter: /.*/u },
              ({ kind, path: specifier, resolveDir }) => {
                if (kind === "entry-point") {
                  return null;
                }

                if (!specifier.startsWith(".")) {
                  bare.add(specifier);

                  return { external: true, path: specifier };
                }

                const target = path.resolve(resolveDir, specifier);

                if (path.relative(directory, target).startsWith("..")) {
                  escaping.add(specifier);

                  return { external: true, path: specifier };
                }

                return null;
              }
            );
          },
        },
      ],
      tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
      write: false,
    }),
  });

  if (escaping.size > 0) {
    return yield* new SourceRejected({
      diagnostics: `Imports outside the submitted files: ${[...escaping].join(", ")}`,
    });
  }

  const refused = [...bare].filter(
    (specifier) => !allowedBuildImport.test(specifier)
  );

  if (refused.length > 0) {
    return yield* new SourceRejected({
      diagnostics: `Imports ${refused.join(", ")}. A Scraper built on the instance imports only effect, the @scwrap SDKs (${buildSdks.map((sdk) => `@scwrap/${sdk}`).join(", ")}), the curated packages (${Object.entries(
        curatedBuildPackages
      )
        .map(([name, version]) => `${name} ${version}`)
        .join(", ")}) and its own files.`,
    });
  }

  return yield* Effect.void;
});

const typecheck = Effect.fn("BuildCheck.typecheck")(function* typecheck(
  directory: string,
  root: string
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const handle = yield* spawner.spawn(
    ChildProcess.make(
      "node",
      [
        path.join(root, "node_modules", "typescript", "bin", "tsc"),
        "-p",
        "tsconfig.json",
        "--pretty",
        "false",
      ],
      { cwd: directory }
    )
  );

  const output = yield* handle.all.pipe(Stream.decodeText, Stream.mkString);

  return CheckResult.make({
    diagnostics: output.trimEnd(),
    ok: (yield* handle.exitCode) === 0,
  });
}, Effect.scoped);

export const checkSource = Effect.fn("BuildCheck.check")(
  function* checkSource(options: {
    readonly root: string;
    readonly tsconfig: typeof Tsconfig.Type;
    readonly files: typeof Files.Type;
    readonly entry?: string | undefined;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const directory = yield* fs.makeTempDirectoryScoped({
      directory: options.root,
      prefix: ".build-",
    });

    const names = Object.keys(options.files);

    for (const [name, content] of Object.entries(options.files)) {
      const target = path.resolve(directory, name);

      if (path.relative(directory, target).startsWith("..")) {
        return yield* new SourceRejected({
          diagnostics: `${name} is outside the build`,
        });
      }

      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, content);
    }

    yield* timed(
      checkImports(
        directory,
        names.map((name) => path.join(directory, name))
      ),
      () => `imports of ${names.length} files checked`
    );

    yield* fs.writeFileString(
      path.join(directory, "tsconfig.json"),
      JSON.stringify({ ...options.tsconfig, include: names })
    );

    const checked = yield* timed(
      typecheck(directory, options.root),
      ({ ok }) => `typecheck ${ok ? "passed" : "failed"}`
    );

    if (!checked.ok || options.entry === undefined) {
      return checked;
    }

    const { code } = yield* timed(
      bundleRelease(
        (yield* path.toFileUrl(path.join(directory, options.entry))).href
      ),
      (bundled) =>
        `${options.entry ?? ""} bundled to ${(bundled.code.length / 1024).toFixed(1)} KiB from ${bundled.inputs.length} modules`
    ).pipe(
      Effect.mapError(
        ({ reason }) => new SourceRejected({ diagnostics: reason })
      )
    );

    return CheckResult.make({ ...checked, code });
  },
  Effect.catchTag("SourceRejected", ({ diagnostics }) =>
    Effect.succeed(CheckResult.make({ diagnostics, ok: false }))
  ),
  Effect.scoped
);

const main = Effect.gen(function* main() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = import.meta.dirname;

  const tsconfig = yield* fs
    .readFileString(path.join(root, "tsconfig.base.json"))
    .pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Tsconfig))));

  const stdio = yield* Stdio.Stdio;

  const files = yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.mkString,
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Files)))
  );

  const [entry] = yield* stdio.args;

  const result = yield* checkSource({
    entry,
    files,
    root,
    tsconfig,
  });

  yield* Console.log(
    yield* Schema.encodeEffect(Schema.fromJsonString(CheckResult))(result)
  );
});

if (import.meta.main) {
  NodeRuntime.runMain(main.pipe(Effect.provide(NodeServices.layer)));
}
