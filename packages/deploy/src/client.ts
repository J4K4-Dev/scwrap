// @effect-diagnostics nodeBuiltinImport:off -- Build entrypoints are local file URLs; this client never enters execution bundles.
import { fileURLToPath } from "node:url";

import { Effect, Predicate, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type { HttpClientResponse } from "effect/http";
import effectPackage from "effect/package.json" with { type: "json" };
import { build } from "esbuild";
import type { BuildOptions, Plugin } from "esbuild";

import type { ReleaseSource } from "./index.js";
import {
  Artifact,
  DeploymentCommand,
  DeploymentFailure,
  DeploymentState,
  DeploymentStatus,
  PlatformRollbackCommand,
  RemovalCommand,
  RollbackCommand,
  digest,
  effectVersion,
  maxRunDurationMillis,
  sdkVersion,
  sharedImportsOf,
  sharedModule,
} from "./protocol.js";
import {
  deprecatedSharedExports,
  sharedNamedExports,
  sharedSource,
  sharedWholeModules,
} from "./shared.js";

const sharedSpecifiers = new Set<string>([
  "@scwrap/domain",
  ...sharedWholeModules,
]);

const sharedNames = new Map<string, readonly string[]>(
  Object.entries(sharedNamedExports)
);

const unsupportedImport = (what: string) =>
  `Unsupported shared SDK import: ${what}. A Worker release links Effect from the instance's scwrap-sdk.mjs and cannot bundle a second copy. Import from ${[
    ...sharedSpecifiers,
    ...sharedNames.keys(),
  ]
    .toSorted()
    .join(
      ", "
    )} instead, or share it: add it to src/shared.ts and src/sdk-contract.json in @scwrap/deploy and upgrade the instance (How Releases are built, in the Scwrap docs).`;

const sharedNamespace = (path: string) => {
  const slash = path.lastIndexOf("/");
  const parent = path.slice(0, slash);
  const name = path.slice(slash + 1);

  return sharedSpecifiers.has(parent) ||
    sharedNames.get(parent)?.includes(name) === true
    ? name
    : undefined;
};

export const sharedImports: Plugin = {
  name: "scwrap-shared-sdk",
  setup: (builder) => {
    builder.onResolve(
      { filter: /^(?:effect(?:\/.*)?|@scwrap\/domain)$/u },
      // @effect-diagnostics-next-line asyncFunction:off -- esbuild plugin callbacks are Promise-based; this one checks the parent module exports the namespace.
      async ({ path }) => {
        if (sharedSpecifiers.has(path)) {
          return { external: true, path: sharedModule };
        }

        if (sharedNames.has(path)) {
          return { namespace: "scwrap-shared", path };
        }

        const namespace = sharedNamespace(path);

        const parent: unknown =
          namespace === undefined
            ? undefined
            : await import(path.slice(0, path.lastIndexOf("/")));

        return namespace !== undefined &&
          Predicate.isObject(parent) &&
          Object.hasOwn(parent, namespace)
          ? { namespace: "scwrap-shared-module", path }
          : { errors: [{ text: unsupportedImport(path) }] };
      }
    );
    builder.onResolve({ filter: /^scwrap-sdk\.mjs$/u }, ({ path }) => ({
      external: true,
      path,
    }));
    builder.onLoad(
      { filter: /./u, namespace: "scwrap-shared" },
      ({ path }) => ({
        contents: `export { ${(sharedNames.get(path) ?? []).join(", ")} } from ${JSON.stringify(sharedModule)};`,
        loader: "js",
      })
    );
    builder.onLoad(
      { filter: /./u, namespace: "scwrap-shared-module" },
      // @effect-diagnostics-next-line asyncFunction:off -- esbuild plugin callbacks are Promise-based; this one reads a module's export names.
      async ({ path }) => {
        const loaded: unknown = await import(path);

        const members = (
          Predicate.isObject(loaded) ? Object.keys(loaded) : []
        ).filter((member) => member !== "default");

        return {
          contents: [
            `import { ${sharedNamespace(path) ?? ""} as shared } from ${JSON.stringify(sharedModule)};`,
            ...members.map(
              (member, index) =>
                `const m${index} = shared[${JSON.stringify(member)}];`
            ),
            `export { ${members.map((member, index) => `m${index} as ${member}`).join(", ")} };`,
          ].join("\n"),
          loader: "js",
        };
      }
    );
  },
};

const bundle = (options: BuildOptions) =>
  Effect.tryPromise({
    catch: (cause) =>
      new DeploymentFailure({
        reason: String(cause).replaceAll(
          /No matching export in "scwrap-shared:(?<specifier>[^"]+)" for import "(?<name>[^"]+)"/gu,
          (_match, specifier: string, name: string) =>
            unsupportedImport(`${name} from ${specifier}`)
        ),
      }),
    try: build.bind(undefined, {
      bundle: true,
      format: "esm",
      metafile: true,
      minify: true,
      target: "es2022",
      treeShaking: true,
      write: false,
      ...options,
    }),
  }).pipe(
    Effect.flatMap((result) => {
      const output = result.outputFiles?.[0];

      return output === undefined
        ? Effect.fail(
            new DeploymentFailure({ reason: "Build emitted no module" })
          )
        : Effect.succeed({
            code: output.text,
            inputs: Object.keys(result.metafile?.inputs ?? {}),
          });
    })
  );

export const buildSharedModule = () =>
  bundle({
    alias: {
      "@scwrap/domain": fileURLToPath(import.meta.resolve("@scwrap/domain")),
    },
    platform: "browser",
    stdin: {
      contents: sharedSource,
      loader: "js",
      resolveDir: fileURLToPath(new URL("../", import.meta.url)),
    },
  }).pipe(Effect.map(({ code }) => ({ content: code, name: sharedModule })));

const withoutRunner = (releaseModule: string): Plugin => ({
  name: "scwrap-runner-stays-out",
  setup: (builder) => {
    builder.onResolve({ filter: /./u }, ({ importer, kind, path }) =>
      kind === "dynamic-import" && importer === releaseModule
        ? { namespace: "scwrap-runner", path }
        : undefined
    );
    builder.onLoad({ filter: /./u, namespace: "scwrap-runner" }, () => ({
      contents: "export default undefined;",
      loader: "js",
    }));
  },
});

const prepare = Effect.fn("Deployment.prepare")(function* prepare(
  release: ReleaseSource
) {
  if (effectPackage.version !== effectVersion) {
    return yield* new DeploymentFailure({
      reason: `Releases build against effect ${effectPackage.version}, but the instance shares effect ${effectVersion}. Install effect ${effectVersion} exactly.`,
    });
  }

  if (
    release.maxRunDuration !== undefined &&
    !(
      release.maxRunDuration > 0 &&
      release.maxRunDuration <= maxRunDurationMillis
    )
  ) {
    return yield* new DeploymentFailure({
      reason: `${release.id}: maxRunDuration must be more than 0 and at most ${maxRunDurationMillis / 60_000} minutes`,
    });
  }

  const source = fileURLToPath(release.module);

  const worker = yield* bundle({
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
    platform: "browser",
    plugins:
      release.runner === undefined
        ? [sharedImports]
        : [withoutRunner(source), sharedImports],
    stdin: {
      contents: `import release from ${JSON.stringify(source)}; export const definition=release.definition; export const stream=release.stream; export const revision=release.revision; export const maxRunDuration=release.maxRunDuration;`,
      loader: "js",
      resolveDir: fileURLToPath(new URL(".", release.module)),
    },
  });

  const embedded = worker.inputs.find((input) =>
    /node_modules\/effect\//u.test(input)
  );

  if (embedded !== undefined) {
    return yield* new DeploymentFailure({
      reason: `Release embeds Effect instead of the shared SDK module: ${embedded}. A dependency imports its own copy of effect by path. Make it import effect by package name, with effect ${effectVersion} as a peer dependency, so the build links it to scwrap-sdk.mjs.`,
    });
  }

  const deprecated = [...sharedImportsOf(worker.code)].filter((name) =>
    Object.hasOwn(deprecatedSharedExports, name)
  );

  const base = {
    code: worker.code,
    digest: yield* digest(worker.code),
    effectVersion,
    id: release.id,
    revision: release.revision,
    sdkVersion,
  };

  if (release.runner === undefined) {
    return {
      artifact: yield* Schema.decodeUnknownEffect(Artifact, {
        onExcessProperty: "error",
      })(base),
      deprecated,
      inputs: worker.inputs,
    };
  }

  const node = yield* bundle({
    external: ["effect", "effect/*", "effect-playwright", "playwright"],
    platform: "node",
    stdin: {
      contents: `import release from ${JSON.stringify(source)}; const { default: runner } = await release.runner; export const run = runner.run; export const browser = runner.browser; export const scraper = runner.scraper;`,
      loader: "js",
      resolveDir: fileURLToPath(new URL(".", release.module)),
    },
  });

  return {
    artifact: yield* Schema.decodeUnknownEffect(Artifact, {
      onExcessProperty: "error",
    })({ ...base, nodeCode: node.code, nodeDigest: yield* digest(node.code) }),
    deprecated,
    inputs: [...worker.inputs, ...node.inputs],
  };
});

const rejected = (
  action: string,
  response: HttpClientResponse.HttpClientResponse
) =>
  response.text.pipe(
    Effect.orElseSucceed(() => ""),
    Effect.flatMap((body) =>
      Effect.fail(
        new DeploymentFailure({
          reason: `${action} returned HTTP ${response.status}${body === "" ? "" : `: ${body.slice(0, 500)}`}`,
        })
      )
    )
  );

export const createDeployer = (options: {
  readonly instance: string;
  readonly token: Redacted.Redacted;
}) => {
  const send = Effect.fn("Deployment.send")(function* send(
    request: (url: string) => HttpClientRequest.HttpClientRequest,
    route = "/deployments"
  ) {
    const url = yield* Effect.try({
      catch: () => new DeploymentFailure({ reason: "Invalid instance URL" }),
      try: () => new URL(options.instance),
    });

    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      return yield* new DeploymentFailure({
        reason: "Instance must be an HTTPS URL without credentials",
      });
    }

    return yield* HttpClient.execute(
      request(`${url.href.replace(/\/$/u, "")}${route}`).pipe(
        HttpClientRequest.bearerToken(options.token)
      )
    ).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" })
    );
  });

  const readDeployments = Effect.fn("Deployment.readDeployments")(
    function* readDeployments() {
      const response = yield* send(
        HttpClientRequest.get,
        "/deployments?include=isolation,runs"
      );

      if (response.status < 200 || response.status >= 300) {
        return yield* rejected("Reading deployments", response);
      }

      return yield* response.json.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(DeploymentState, {
            onExcessProperty: "error",
          })
        )
      );
    }
  );

  const submit = Effect.fn("Deployment.submit")(function* submit(
    command:
      | typeof DeploymentCommand.Type
      | typeof RemovalCommand.Type
      | typeof RollbackCommand.Type
      | typeof PlatformRollbackCommand.Type
  ) {
    const checked = yield* Schema.decodeEffect(
      Schema.Union([
        DeploymentCommand,
        RemovalCommand,
        RollbackCommand,
        PlatformRollbackCommand,
      ]),
      { onExcessProperty: "error" }
    )(command);

    const response = yield* send(
      (url) =>
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.bodyText(
            JSON.stringify(checked),
            "application/json"
          )
        ),
      "rollbackPlatform" in checked ? "/platform-deployments" : "/deployments"
    );

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected("Deployment", response);
    }

    return yield* response.json.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(DeploymentStatus, {
          onExcessProperty: "error",
        })
      )
    );
  });

  const deploy = Effect.fn("Deployment.deploy")(function* deploy(
    release: ReleaseSource,
    command: Omit<typeof DeploymentCommand.Type, "artifact">
  ) {
    const { artifact, inputs } = yield* prepare(release);

    return { inputs, status: yield* submit({ ...command, artifact }) };
  });

  const rotateSecret = Effect.fn("Deployment.rotateSecret")(
    function* rotateSecret(name: string, value: Redacted.Redacted) {
      const response = yield* send(
        (url) =>
          HttpClientRequest.put(url).pipe(
            HttpClientRequest.bodyText(Redacted.value(value), "text/plain")
          ),
        `/secrets/${encodeURIComponent(name)}`
      );

      if (response.status < 200 || response.status >= 300) {
        return yield* rejected(`Rotating ${name}`, response);
      }

      return yield* response.json.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Struct({
              generation: Schema.NullOr(Schema.String),
              name: Schema.String,
              versionId: Schema.String,
            })
          )
        )
      );
    }
  );

  return { deploy, prepare, readDeployments, rotateSecret, submit };
};
