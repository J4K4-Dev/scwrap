import { NodeRuntime, NodeServices } from "@effect/platform-node";
import {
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

const sdks = [
  "ai-cloudflare",
  "browser",
  "captcha-templates",
  "client",
  "deploy",
  "domain",
  "platform-apify",
];

const allowedImport = new RegExp(
  `^(?:effect|@scwrap/(?:${sdks.join("|")}))(?:/.+)?$`,
  "u"
);

class SourceRejected extends Schema.TaggedError<SourceRejected>()(
  "SourceRejected",
  { diagnostics: Schema.String }
) {}

const CheckResult = Schema.Struct({
  diagnostics: Schema.String,
  ok: Schema.Boolean,
});

const Tsconfig = Schema.Record(Schema.String, Schema.Json);

const Files = Schema.Record(Schema.String, Schema.String);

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
    (specifier) => !allowedImport.test(specifier)
  );

  if (refused.length > 0) {
    return yield* new SourceRejected({
      diagnostics: `Imports ${refused.join(", ")}. A Scraper built on the instance imports only effect, the @scwrap SDKs (${sdks.map((sdk) => `@scwrap/${sdk}`).join(", ")}) and its own files.`,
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

    yield* checkImports(
      directory,
      names.map((name) => path.join(directory, name))
    );

    yield* fs.writeFileString(
      path.join(directory, "tsconfig.json"),
      JSON.stringify({ ...options.tsconfig, include: names })
    );

    return yield* typecheck(directory, options.root);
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

  const result = yield* checkSource({ files, root, tsconfig });

  yield* Console.log(
    yield* Schema.encodeEffect(Schema.fromJsonString(CheckResult))(result)
  );
});

if (import.meta.main) {
  NodeRuntime.runMain(main.pipe(Effect.provide(NodeServices.layer)));
}
