// @effect-diagnostics nodeBuiltinImport:off -- Build entrypoints are local file URLs; this client never enters execution bundles.
import { readFile } from "node:fs/promises";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import { RunsApi } from "@scwrap/client/protocol";
import {
  Duration,
  Effect,
  Option,
  Predicate,
  Redacted,
  Result,
  Schedule,
  Schema,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
} from "effect/http";
import type { HttpClientResponse } from "effect/http";
import { HttpApi, HttpApiClient } from "effect/http-api";
import effectPackage from "effect/package.json" with { type: "json" };
import { build } from "esbuild";
import type { BuildOptions, Plugin, PluginBuild } from "esbuild";

import type { ReleaseSource } from "./index.js";
import type {
  BuildBatch,
  BuildStatus,
  ConnectionEntry,
  GitHubSource,
  InstallationRequest,
} from "./protocol.js";
import {
  UsersCommand,
  allowedBuildImport,
  Artifact,
  BuildsApi,
  BuildRequest,
  ConnectionRequest,
  ControllerApi,
  DeploymentFailure,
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

export const prepare = Effect.fn("Deployment.prepare")(function* prepare(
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

interface Refusal {
  readonly code: string;
  readonly error: string;
  readonly reason?: string;
  readonly status: number;
}

type Failed =
  | Refusal
  | DeploymentFailure
  | HttpClientError.HttpClientError
  | Schema.SchemaError;

const refusalReason = (action: string, { status, ...body }: Refusal) =>
  `${action} returned HTTP ${status}: ${JSON.stringify(body).slice(0, 500)}`;

const refused =
  (action: string) =>
  (
    failure: Failed
  ): Effect.Effect<
    never,
    DeploymentFailure | HttpClientError.HttpClientError | Schema.SchemaError
  > => {
    if (HttpClientError.isHttpClientError(failure)) {
      const { response } = failure;

      return response === undefined ||
        (response.status >= 200 && response.status < 300)
        ? Effect.fail(failure)
        : rejected(action, response);
    }

    return "_tag" in failure
      ? Effect.fail(failure)
      : Effect.fail(
          new DeploymentFailure({ reason: refusalReason(action, failure) })
        );
  };

class BuildConflict extends Schema.TaggedError<BuildConflict>()(
  "BuildConflict",
  { reason: Schema.String }
) {}

const buildRefused = (
  failure: Failed
): Effect.Effect<
  never,
  | BuildConflict
  | DeploymentFailure
  | HttpClientError.HttpClientError
  | Schema.SchemaError
> =>
  !("_tag" in failure) && failure.status === 409
    ? Effect.fail(
        new BuildConflict({ reason: refusalReason("Build", failure) })
      )
    : refused("Build")(failure);

const buildWait = "10 minutes";

const untilServed = Schedule.recurs(24).pipe(
  Schedule.setInputType<HttpClientResponse.HttpClientResponse>(),
  Schedule.modifyDelay(({ input }) => {
    const header = input.headers["retry-after"];

    if (input.status !== 503 || header === undefined) {
      return Effect.succeed(Duration.zero);
    }

    const parsed = Headers.parseRetryAfter(header);

    return Effect.succeed(
      Result.isSuccess(parsed) && Predicate.isTagged(parsed.success, "Duration")
        ? Duration.min(parsed.success.duration, Duration.seconds(30))
        : Duration.zero
    );
  }),
  Schedule.while(({ duration }) => !Duration.isZero(duration))
);

const instanceClient =
  (token: Redacted.Redacted) => (client: HttpClient.HttpClient) =>
    client.pipe(
      HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      HttpClient.transform((response) =>
        response.pipe(
          Effect.repeat({ schedule: untilServed }),
          Effect.provideService(FetchHttpClient.RequestInit, {
            redirect: "error",
          })
        )
      )
    );

const { deployments } = ControllerApi.groups;

const strict = { onExcessProperty: "error" } as const;

const DeploymentApi = ControllerApi.add(
  deployments.add(
    deployments.endpoints.list.annotate(HttpApi.SuccessParseOptions, strict),
    deployments.endpoints.deploy.annotate(HttpApi.SuccessParseOptions, strict),
    deployments.endpoints.deployPlatform.annotate(
      HttpApi.SuccessParseOptions,
      strict
    )
  )
);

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

export const Instance = Schema.URLFromString.check(
  Schema.makeFilter(
    (url) =>
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === ""
  )
);

export const createDeployer = (options: {
  readonly instance: string;
  readonly token: Redacted.Redacted;
}) => {
  const transformClient = instanceClient(options.token);

  const instance = Schema.decodeEffect(Instance)(options.instance).pipe(
    Effect.map((url) => url.href.replace(/\/$/u, "")),
    Effect.mapError(
      () =>
        new DeploymentFailure({
          reason: URL.canParse(options.instance)
            ? "Instance must be an HTTPS URL without credentials"
            : "Invalid instance URL",
        })
    )
  );

  const controller = instance.pipe(
    Effect.flatMap((baseUrl) =>
      HttpApiClient.make(DeploymentApi, { baseUrl, transformClient })
    )
  );

  const builds = instance.pipe(
    Effect.flatMap((baseUrl) =>
      HttpApiClient.make(BuildsApi, { baseUrl, transformClient })
    )
  );

  const readDeployments = Effect.fn("Deployment.readDeployments")(
    function* readDeployments() {
      const api = yield* controller;

      return yield* api.deployments
        .list({ query: { include: "isolation,runs" } })
        .pipe(Effect.catch(refused("Reading deployments")));
    }
  );

  const submit = Effect.fn("Deployment.submit")(function* submit(
    command:
      | typeof RemovalCommand.Type
      | typeof RollbackCommand.Type
      | typeof PlatformRollbackCommand.Type
      | typeof UsersCommand.Type
  ) {
    const checked = yield* Schema.decodeEffect(
      Schema.Union([
        RemovalCommand,
        RollbackCommand,
        PlatformRollbackCommand,
        UsersCommand,
      ]),
      { onExcessProperty: "error" }
    )(command);

    const api = yield* controller;

    return yield* (
      "rollbackPlatform" in checked || "users" in checked
        ? api.deployments.deployPlatform({ payload: checked })
        : api.deployments.deploy({ payload: checked })
    ).pipe(Effect.catch(refused("Deployment")));
  });

  const readUsers = Effect.fn("Deployment.readUsers")(function* readUsers() {
    const api = yield* controller;

    return yield* api.accounts
      .listUsers()
      .pipe(Effect.catch(refused("Reading the users")));
  });

  const addUser = Effect.fn("Deployment.addUser")(function* addUser(
    name: string,
    admin: boolean
  ) {
    const api = yield* controller;

    return yield* api.accounts
      .addUser({ payload: { admin, name } })
      .pipe(Effect.catch(refused(`Adding ${name}`)));
  });

  const createToken = Effect.fn("Deployment.createToken")(function* createToken(
    name: string,
    user?: string
  ) {
    const api = yield* controller;

    return yield* api.accounts
      .createToken({ payload: user === undefined ? { name } : { name, user } })
      .pipe(Effect.catch(refused(`Making token ${name}`)));
  });

  const revokeToken = Effect.fn("Deployment.revokeToken")(function* revokeToken(
    user: string,
    name: string
  ) {
    const api = yield* controller;

    return yield* api.accounts
      .revokeToken({ params: { name, user } })
      .pipe(Effect.catch(refused(`Revoking ${user}/${name}`)));
  });

  const rotateSecret = Effect.fn("Deployment.rotateSecret")(
    function* rotateSecret(name: string, value: Redacted.Redacted) {
      const api = yield* controller;

      return yield* api.accounts
        .rotateSecret({ params: { name }, payload: Redacted.value(value) })
        .pipe(Effect.catch(refused(`Rotating ${name}`)));
    }
  );

  const readConnections = Effect.fn("Deployment.readConnections")(
    function* readConnections() {
      const api = yield* controller;

      return yield* api.connections
        .list()
        .pipe(Effect.catch(refused("Reading connections")));
    }
  );

  const connect = Effect.fn("Deployment.connect")(function* connect(
    request: typeof ConnectionRequest.Type
  ) {
    const payload = yield* Schema.decodeEffect(ConnectionRequest)(request);
    const api = yield* controller;

    return yield* api.connections
      .connect({ payload })
      .pipe(Effect.catch(refused(`Connecting ${request.provider}`)));
  });

  const disconnect = Effect.fn("Deployment.disconnect")(function* disconnect(
    connection: Pick<typeof ConnectionEntry.Type, "name" | "provider">
  ) {
    const api = yield* controller;

    return yield* api.connections
      .disconnect({
        params: { name: connection.name, provider: connection.provider },
      })
      .pipe(Effect.catch(refused(`Disconnecting ${connection.provider}`)));
  });

  const readBuild = (buildId: string) =>
    builds.pipe(
      Effect.flatMap((api) => api.builds.get({ params: { buildId } })),
      Effect.matchEffect({
        onFailure: buildRefused,
        onSuccess: Effect.succeed,
      }),
      untilConflictClears
    );

  const submitBuild = Effect.fn("Deployment.build")(
    function* submitBuild(request: typeof BuildRequest.Type) {
      const payload = yield* Schema.decodeEffect(BuildRequest, {
        onExcessProperty: "error",
      })(request);

      const first = yield* builds.pipe(
        Effect.flatMap((api) => api.builds.submit({ payload })),
        Effect.matchEffect({
          onFailure: buildRefused,
          onSuccess: Effect.succeed,
        }),
        untilConflictClears
      );

      if (settled(first)) {
        return first;
      }

      const last = yield* readBuild(first.buildId).pipe(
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
    function* deployBuild(buildId: string, target: { readonly force?: true }) {
      const deployOnce = builds.pipe(
        Effect.flatMap((api) =>
          api.builds.deploy({ params: { buildId }, payload: target })
        ),
        Effect.matchEffect({
          onFailure: buildRefused,
          onSuccess: Effect.succeed,
        }),
        untilConflictClears
      );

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

  const readDeployment = Effect.fn("Deployment.readDeployment")(
    function* readDeployment(deploymentId: string) {
      const api = yield* controller;

      return yield* api.deployments
        .get({ params: { deploymentId } })
        .pipe(Effect.catch(refused(`Reading deployment ${deploymentId}`)));
    }
  );

  const deployBatch = Effect.fn("Deployment.deployBatch")(function* deployBatch(
    payload: typeof BuildBatch.Type
  ) {
    const first = yield* builds.pipe(
      Effect.flatMap((api) => api.builds.batch({ payload })),
      Effect.matchEffect({
        onFailure: buildRefused,
        onSuccess: Effect.succeed,
      }),
      untilConflictClears,
      Effect.catchTag("BuildConflict", ({ reason }) =>
        Effect.fail(new DeploymentFailure({ reason }))
      )
    );

    if (first.status === "active" || first.deploymentId === undefined) {
      return first;
    }

    return yield* readDeployment(first.deploymentId).pipe(
      Effect.delay("2 seconds"),
      Effect.repeat({
        schedule: Schedule.spaced("2 seconds"),
        while: (result) => result.status === "pending",
      }),
      Effect.timeoutOption(buildWait),
      Effect.map(Option.getOrElse(() => first))
    );
  });

  const readHistory = Effect.fn("Deployment.readHistory")(
    function* readHistory() {
      const api = yield* controller;

      return yield* api.deployments
        .history()
        .pipe(Effect.catch(refused("Reading the deployment history")));
    }
  );

  const listBuilds = Effect.fn("Deployment.listBuilds")(function* listBuilds(
    limit?: number
  ) {
    const api = yield* builds;

    return yield* api.builds
      .list({ query: { limit: limit ?? 20 } })
      .pipe(Effect.catch(refused("Listing builds")));
  });

  const readBuildLog = Effect.fn("Deployment.readBuildLog")(
    function* readBuildLog(buildId: string) {
      const api = yield* builds;

      return yield* api.builds
        .log({ params: { buildId } })
        .pipe(Effect.catch(refused(`Reading build ${buildId}'s log`)));
    }
  );

  const runs = instance.pipe(
    Effect.flatMap((baseUrl) =>
      HttpApiClient.make(RunsApi, { baseUrl, transformClient })
    )
  );

  const answeredRecord = <E>(
    call: Effect.Effect<
      readonly [unknown, HttpClientResponse.HttpClientResponse],
      E
    >
  ) =>
    call.pipe(
      Effect.flatMap(([, response]) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
      Effect.flatMap(resultOf)
    );

  const readSource = Effect.fn("Deployment.readSource")(function* readSource(
    id: string,
    releaseDigest?: string
  ) {
    const api = yield* runs;
    const query = releaseDigest === undefined ? {} : { digest: releaseDigest };

    const source = yield* api.runs
      .source({ params: { id }, query })
      .pipe(Effect.catch(refused(`Reading the source of ${id}`)));

    return yield* Schema.decodeUnknownEffect(ScraperSource)(source);
  });

  const startRun = Effect.fn("Deployment.startRun")(function* startRun(
    id: string,
    input: Schema.Json
  ) {
    const api = yield* runs;

    const response = yield* api.runs
      .run({
        headers: {},
        params: { id },
        payload: input,
        responseMode: "response-only",
      })
      .pipe(Effect.catch(refused(`Running ${id}`)));

    if (response.status < 200 || response.status >= 300) {
      return yield* rejected(`Running ${id}`, response);
    }

    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
      Effect.flatMap(resultOf)
    );
  });

  const readResult = Effect.fn("Deployment.readResult")(function* readResult(
    resultId: string
  ) {
    const api = yield* runs;

    return yield* api.runs
      .result({ params: { resultId }, responseMode: "decoded-and-response" })
      .pipe(
        Effect.catch(refused(`Reading result ${resultId}`)),
        answeredRecord
      );
  });

  const streamItems = (resultId: string) =>
    Stream.unwrap(
      Effect.gen(function* openItems() {
        const api = yield* runs;

        return yield* api.runs
          .items({ params: { resultId } })
          .pipe(Effect.catch(refused(`Reading the items of ${resultId}`)));
      })
    );

  const readItems = Effect.fn("Deployment.readItems")((resultId: string) =>
    streamItems(resultId).pipe(Stream.decodeText, Stream.mkString)
  );

  return {
    addSource: Effect.fn("Deployment.addSource")(function* addSource(
      payload: typeof GitHubSource.Type
    ) {
      const api = yield* controller;

      return yield* api.deployments
        .addSource({ payload })
        .pipe(Effect.catch(refused("Adding source")));
    }),
    addUser,
    build: submitBuild,
    checkUpdate: Effect.fn("Deployment.checkUpdate")(function* checkUpdate(
      name: string
    ) {
      const api = yield* controller;

      return yield* api.deployments
        .checkUpdate({ params: { name } })
        .pipe(Effect.catch(refused("Checking for updates")));
    }),
    connect,
    createToken,
    deployBatch,
    deployBuild,
    disconnect,
    install: Effect.fn("Deployment.install")(function* install(
      payload: typeof InstallationRequest.Type
    ) {
      const api = yield* controller;

      return yield* api.deployments
        .install({ payload })
        .pipe(Effect.catch(refused("Installing bundle")));
    }),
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
    reconnectSource: Effect.fn("Deployment.reconnectSource")(
      function* reconnectSource(name: string) {
        const api = yield* controller;

        return yield* api.deployments
          .reconnectSource({ params: { name } })
          .pipe(Effect.catch(refused("Reconnecting GitHub source")));
      }
    ),
    revokeToken,
    rotateSecret,
    setUpdateToken: Effect.fn("Deployment.setUpdateToken")(
      function* setUpdateToken(token: Redacted.Redacted | null) {
        const api = yield* controller;

        return yield* api.deployments
          .setUpdateToken({
            payload: { token: token === null ? null : Redacted.value(token) },
          })
          .pipe(Effect.catch(refused("Setting GitHub update token")));
      }
    ),
    startRun,
    streamItems,
    submit,
  };
};
