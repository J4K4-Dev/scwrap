// @effect-diagnostics nodeBuiltinImport:off -- Build entrypoints are local file URLs; this client never enters execution bundles.
import { readFile } from "node:fs/promises";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import {
  Duration,
  Effect,
  Option,
  Predicate,
  Redacted,
  Schedule,
  Schema,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type { HttpClientResponse } from "effect/http";
import effectPackage from "effect/package.json" with { type: "json" };
import { build } from "esbuild";
import type { BuildOptions, Plugin, PluginBuild } from "esbuild";

import type { ReleaseSource } from "./index.js";
import {
  ClearAliasesCommand,
  ForkCommand,
  ShareCommand,
  TokenLink,
  UserList,
  UsersCommand,
  allowedBuildImport,
  BuildList,
  BuildLog,
  Artifact,
  BuildRequest,
  BuildStatus,
  ConnectionEntry,
  ConnectionList,
  ConnectionRequest,
  DeploymentFailure,
  DeploymentState,
  DeploymentStatus,
  PlatformRollbackCommand,
  RemovalCommand,
  RollbackCommand,
  ScraperSource,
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
    )} instead, or share it: add it to src/shared.ts and src/sdk-contract.json in @scwrap/deploy and upgrade the instance (https://scwrap.dev/deploy/how-releases-are-built).`;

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

export const bundleRelease = Effect.fn("Deployment.bundleRelease")(
  function* bundleRelease(module: string) {
    if (effectPackage.version !== effectVersion) {
      return yield* new DeploymentFailure({
        reason: `Releases build against effect ${effectPackage.version}, but the instance shares effect ${effectVersion}. Install effect ${effectVersion} exactly.`,
      });
    }

    const worker = yield* bundle({
      conditions: ["workerd", "worker", "browser"],
      external: ["cloudflare:*", "node:*"],
      platform: "browser",
      plugins: [sharedImports],
      stdin: {
        contents: `import release from ${JSON.stringify(fileURLToPath(module))}; export const definition=release.definition; export const stream=release.stream; export const revision=release.revision; export const maxRunDuration=release.maxRunDuration;`,
        loader: "js",
        resolveDir: fileURLToPath(new URL(".", module)),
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

    return worker;
  }
);

const importSpecifier =
  /(?<prefix>\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(?<quote>["'])(?<specifier>[^"'\n]+)\k<quote>/gu;

const relativeImport = (importer: string, target: string) => {
  const path = nodePath.relative(nodePath.dirname(importer), target);

  return path.startsWith(".") ? path : `./${path}`;
};

const localSource = Effect.fnUntraced(function* localSource(
  builder: PluginBuild,
  file: string
) {
  const text = yield* Effect.promise(
    // oxlint-disable-next-line typescript/promise-function-async -- reading a source file is a Promise I/O boundary.
    () => readFile(file, "utf-8")
  );

  const imports: string[] = [];
  let rewritten = "";
  let copied = 0;

  for (const match of text.matchAll(importSpecifier)) {
    const specifier = match.groups?.specifier ?? "";

    const resolved = allowedBuildImport.test(specifier)
      ? undefined
      : yield* Effect.promise(
          builder.resolve.bind(builder, specifier, {
            kind: "import-statement",
            resolveDir: nodePath.dirname(file),
          })
        );

    if (
      resolved !== undefined &&
      resolved.errors.length === 0 &&
      !resolved.external &&
      !resolved.path.includes("/node_modules/")
    ) {
      if (!resolved.path.endsWith(".ts")) {
        return yield* new DeploymentFailure({
          reason: `${file} imports ${specifier}, which is ${resolved.path}. A build on the instance takes only .ts files.`,
        });
      }

      imports.push(resolved.path);

      if (!specifier.startsWith(".")) {
        const start = match.index + match[0].lastIndexOf(specifier);

        rewritten += `${text.slice(copied, start)}${relativeImport(file, resolved.path)}`;
        copied = start + specifier.length;
      }
    }
  }

  return { imports, text: `${rewritten}${text.slice(copied)}` };
});

const commonDirectory = (files: readonly string[]) => {
  const [first = [], ...rest] = files.map((file) =>
    nodePath.dirname(file).split("/")
  );

  let common = first;

  for (const parts of rest) {
    const differs = common.findIndex((part, index) => parts[index] !== part);

    if (differs !== -1) {
      common = common.slice(0, differs);
    }
  }

  return common.join("/");
};

export const collectSource = Effect.fn("Deployment.collectSource")(
  function* collectSource(module: string) {
    const entry = module.startsWith("file:")
      ? fileURLToPath(module)
      : nodePath.resolve(module);

    if (!entry.endsWith(".ts")) {
      return yield* new DeploymentFailure({
        reason: `${module} is not a .ts file. The instance builds a Release from its TypeScript source.`,
      });
    }

    const services = yield* Effect.context();
    const sources = new Map<string, string>();
    const refused: DeploymentFailure[] = [];

    yield* Effect.tryPromise({
      catch: (cause) =>
        new DeploymentFailure({
          reason: `Cannot collect the source of ${module}: ${String(cause)}`,
        }),
      try: build.bind(undefined, {
        conditions: ["types", "import"],
        logLevel: "silent",
        mainFields: ["types", "module", "main"],
        platform: "neutral",
        plugins: [
          {
            name: "scwrap-source",
            setup: (builder) => {
              builder.onStart(
                // oxlint-disable-next-line typescript/promise-function-async -- esbuild's onStart is Promise-based; resolving needs its build.
                () =>
                  Effect.runPromiseWith(services)(
                    Effect.gen(function* walk() {
                      const queue = [entry];

                      for (const file of queue) {
                        if (!sources.has(file)) {
                          const { imports, text } = yield* localSource(
                            builder,
                            file
                          );

                          sources.set(file, text);
                          queue.push(...imports);
                        }
                      }

                      return {};
                    }).pipe(
                      Effect.catchTag("DeploymentFailure", (failure) =>
                        Effect.sync(() => {
                          refused.push(failure);

                          return {};
                        })
                      )
                    )
                  )
              );
            },
          },
        ],
        stdin: { contents: "", loader: "js" },
        write: false,
      }),
    });

    const [failure] = refused;

    if (failure !== undefined) {
      return yield* failure;
    }

    const root = commonDirectory([...sources.keys()]);

    return {
      entry: nodePath.relative(root, entry),
      files: Object.fromEntries(
        [...sources].map(([file, text]) => [
          nodePath.relative(root, file),
          text,
        ])
      ),
    };
  }
);

const prepare = Effect.fn("Deployment.prepare")(function* prepare(
  release: ReleaseSource
) {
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

  const worker = yield* bundleRelease(release.module);

  const deprecated = [...sharedImportsOf(worker.code)].filter((name) =>
    Object.hasOwn(deprecatedSharedExports, name)
  );

  return {
    artifact: yield* Schema.decodeUnknownEffect(Artifact, {
      onExcessProperty: "error",
    })({
      code: worker.code,
      digest: yield* digest(worker.code),
      effectVersion,
      id: release.id,
      revision: release.revision,
      sdkVersion,
    }),
    deprecated,
    inputs: worker.inputs,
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

class BuildConflict extends Schema.TaggedError<BuildConflict>()(
  "BuildConflict",
  { reason: Schema.String }
) {}

const buildWait = "10 minutes";

const servedRetries = 24;

const notServedYetWait = (response: HttpClientResponse.HttpClientResponse) => {
  const seconds = Number(response.headers["retry-after"]);

  return response.status === 503 && Number.isInteger(seconds) && seconds > 0
    ? Duration.seconds(Math.min(seconds, 30))
    : undefined;
};

const untilConflictClears = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.retry({
      schedule: Schedule.spaced("5 seconds"),
      times: 24,
      while: (failure) => Predicate.isTagged(failure, "BuildConflict"),
    })
  );

const settled = (status: typeof BuildStatus.Type) =>
  status.status !== "running" && status.deployment?.status !== "pending";

const RunState = Schema.Struct({
  resultId: Schema.NonEmptyString,
  status: Schema.Literals(["running", "completed", "failed"]),
});

const resultOf = (record: Schema.Json) =>
  Schema.decodeUnknownEffect(RunState)(record).pipe(
    Effect.map((state) => ({ ...state, record }))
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

    const once = HttpClient.execute(
      request(`${url.href.replace(/\/$/u, "")}${route}`).pipe(
        HttpClientRequest.bearerToken(options.token)
      )
    ).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" })
    );

    let response = yield* once;

    for (let attempt = 0; attempt < servedRetries; attempt += 1) {
      const wait = notServedYetWait(response);

      if (wait === undefined) {
        break;
      }

      yield* Effect.sleep(wait);
      response = yield* once;
    }

    return response;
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
      | typeof RemovalCommand.Type
      | typeof RollbackCommand.Type
      | typeof PlatformRollbackCommand.Type
      | typeof UsersCommand.Type
      | typeof ShareCommand.Type
      | typeof ForkCommand.Type
      | typeof ClearAliasesCommand.Type
  ) {
    const checked = yield* Schema.decodeEffect(
      Schema.Union([
        RemovalCommand,
        RollbackCommand,
        PlatformRollbackCommand,
        UsersCommand,
        ShareCommand,
        ForkCommand,
        ClearAliasesCommand,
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
      "rollbackPlatform" in checked ||
        "users" in checked ||
        "clearAliases" in checked
        ? "/platform-deployments"
        : "/deployments"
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

  const readUsers = Effect.fn("Deployment.readUsers")(function* readUsers() {
    const response = yield* send(HttpClientRequest.get, "/users");

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected("Reading the users", response);
    }

    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(UserList))
    );
  });

  const account = Effect.fn("Deployment.account")(function* account(
    what: string,
    path: string,
    body: string | null
  ) {
    const response = yield* send(
      (url) =>
        body === null
          ? HttpClientRequest.delete(url)
          : HttpClientRequest.post(url).pipe(
              HttpClientRequest.bodyText(body, "application/json")
            ),
      path
    );

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected(what, response);
    }

    return yield* response.json;
  });

  const issue = (what: string, path: string, body: string) =>
    account(what, path, body).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(TokenLink))
    );

  const addUser = (name: string, admin: boolean) =>
    issue(`Adding ${name}`, "/users", JSON.stringify({ admin, name }));

  const createToken = (name: string, user?: string) =>
    issue(`Making token ${name}`, "/tokens", JSON.stringify({ name, user }));

  const revokeToken = (user: string, name: string) =>
    account(`Revoking ${user}/${name}`, `/tokens/${user}/${name}`, null);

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

  const readConnections = Effect.fn("Deployment.readConnections")(
    function* readConnections() {
      const response = yield* send(HttpClientRequest.get, "/connections");

      if (response.status < 200 || response.status >= 300) {
        return yield* rejected("Reading connections", response);
      }

      return yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ConnectionList))
      );
    }
  );

  const readSource = Effect.fn("Deployment.readSource")(function* readSource(
    id: string,
    releaseDigest?: string
  ) {
    const response = yield* send(
      HttpClientRequest.get,
      `/scrapers/${encodeURIComponent(id)}/source${releaseDigest === undefined ? "" : `?digest=${encodeURIComponent(releaseDigest)}`}`
    );

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected(`Reading the source of ${id}`, response);
    }

    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ScraperSource))
    );
  });

  const connect = Effect.fn("Deployment.connect")(function* connect(
    request: typeof ConnectionRequest.Type
  ) {
    const body = JSON.stringify(
      yield* Schema.decodeEffect(ConnectionRequest)(request)
    );

    const response = yield* send(
      (url) =>
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.bodyText(body, "application/json")
        ),
      "/connections"
    );

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected(`Connecting ${request.provider}`, response);
    }

    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ConnectionEntry))
    );
  });

  const disconnect = Effect.fn("Deployment.disconnect")(function* disconnect(
    connection: Omit<typeof ConnectionEntry.Type, "shared">
  ) {
    const response = yield* send(
      HttpClientRequest.delete,
      `/connections/${connection.provider}/${connection.name}?owner=${encodeURIComponent(connection.owner)}`
    );

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected(`Disconnecting ${connection.provider}`, response);
    }

    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ConnectionEntry))
    );
  });

  const buildOnce = Effect.fn("Deployment.buildOnce")(function* buildOnce(
    route: string,
    body?: string
  ) {
    const response = yield* send(
      (url) =>
        body === undefined
          ? HttpClientRequest.get(url)
          : HttpClientRequest.post(url).pipe(
              HttpClientRequest.bodyText(body, "application/json")
            ),
      route
    );

    if (response.status === 409) {
      return yield* rejected("Build", response).pipe(
        Effect.flatMap(({ reason }) => new BuildConflict({ reason }))
      );
    }

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected("Build", response);
    }

    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(BuildStatus))
    );
  });

  const submitBuild = Effect.fn("Deployment.build")(
    function* submitBuild(request: typeof BuildRequest.Type) {
      const body = JSON.stringify(
        yield* Schema.decodeEffect(BuildRequest, { onExcessProperty: "error" })(
          request
        )
      );

      const first = yield* buildOnce("/builds", body).pipe(untilConflictClears);

      if (settled(first)) {
        return first;
      }

      const last = yield* buildOnce(`/builds/${first.buildId}`).pipe(
        untilConflictClears,
        Effect.delay("2 seconds"),
        Effect.repeat({
          schedule: Schedule.spaced("2 seconds"),
          until: settled,
        }),
        Effect.timeoutOption(buildWait)
      );

      if (Option.isNone(last)) {
        return yield* new DeploymentFailure({
          reason: `Build ${first.buildId} did not finish within ${buildWait}. Run the same command again: the instance continues the same build.`,
        });
      }

      return last.value;
    },
    Effect.catchTag("BuildConflict", ({ reason }) =>
      Effect.fail(new DeploymentFailure({ reason }))
    )
  );

  const deployBuild = Effect.fn("Deployment.deployBuild")(
    function* deployBuild(
      buildId: string,
      target: { readonly force?: true; readonly owner?: string }
    ) {
      const deployOnce = buildOnce(
        `/builds/${encodeURIComponent(buildId)}/deploy`,
        JSON.stringify(target)
      ).pipe(untilConflictClears);

      const first = yield* deployOnce;

      if (settled(first)) {
        return first;
      }

      const last = yield* deployOnce.pipe(
        Effect.delay("2 seconds"),
        Effect.repeat({
          schedule: Schedule.spaced("2 seconds"),
          until: settled,
        }),
        Effect.timeoutOption(buildWait)
      );

      if (Option.isNone(last)) {
        return yield* new DeploymentFailure({
          reason: `Build ${buildId} did not finish deploying within ${buildWait}. Run the same command again: it never deploys the build twice.`,
        });
      }

      return last.value;
    },
    Effect.catchTag("BuildConflict", ({ reason }) =>
      Effect.fail(new DeploymentFailure({ reason }))
    )
  );

  const read = Effect.fn("Deployment.read")(function* read<
    S extends Schema.Top & { readonly DecodingServices: never },
  >(what: string, route: string, schema: S) {
    const response = yield* send(HttpClientRequest.get, route);

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected(what, response);
    }

    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(schema))
    );
  });

  const readDeployment = (deploymentId: string) =>
    read(
      `Reading deployment ${deploymentId}`,
      `/deployments/${encodeURIComponent(deploymentId)}`,
      DeploymentStatus
    );

  const readHistory = () =>
    read("Reading the deployment history", "/deployments/history", Schema.Json);

  const startRun = Effect.fn("Deployment.startRun")(function* startRun(
    id: string,
    input: Schema.Json
  ) {
    const response = yield* send(
      (url) =>
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.bodyText(JSON.stringify(input), "application/json")
        ),
      `/scrapers/${encodeURIComponent(id)}/run`
    );

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected(`Running ${id}`, response);
    }

    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
      Effect.flatMap(resultOf)
    );
  });

  const readResult = (resultId: string) =>
    read(
      `Reading result ${resultId}`,
      `/results/${encodeURIComponent(resultId)}`,
      Schema.Json
    ).pipe(Effect.flatMap(resultOf));

  const readItems = Effect.fn("Deployment.readItems")(function* readItems(
    resultId: string
  ) {
    const response = yield* send(
      HttpClientRequest.get,
      `/results/${encodeURIComponent(resultId)}/items`
    );

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected(`Reading the items of ${resultId}`, response);
    }

    return yield* response.text;
  });

  const listBuilds = Effect.fn("Deployment.listBuilds")(function* listBuilds(
    limit = 20
  ) {
    const response = yield* send(
      HttpClientRequest.get,
      `/builds?limit=${limit}`
    );

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected("Listing builds", response);
    }

    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(BuildList))
    );
  });

  const readBuildLog = Effect.fn("Deployment.readBuildLog")(
    function* readBuildLog(buildId: string) {
      const response = yield* send(
        HttpClientRequest.get,
        `/builds/${encodeURIComponent(buildId)}/log`
      );

      if (response.status < 200 || response.status >= 300) {
        return yield* rejected(`Reading build ${buildId}'s log`, response);
      }

      return yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(BuildLog))
      );
    }
  );

  return {
    addUser,
    build: submitBuild,
    connect,
    createToken,
    deployBuild,
    disconnect,
    listBuilds,
    prepare,
    readBuildLog,
    readConnections,
    readDeployment,
    readDeployments,
    readHistory,
    readItems,
    readResult,
    readSource,
    readUsers,
    revokeToken,
    rotateSecret,
    startRun,
    submit,
  };
};
