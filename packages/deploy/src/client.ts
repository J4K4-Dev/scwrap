// @effect-diagnostics nodeBuiltinImport:off -- Build entrypoints are local file URLs; this client never enters execution bundles.
import { fileURLToPath } from "node:url";

import { RunsApi } from "@scwrap/client/protocol";
import {
  Duration,
  Effect,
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
import type { BuildOptions, Plugin } from "esbuild";

import type { ReleaseSource } from "./index.js";
import type {
  ConnectionEntry,
  GitHubSource,
  InstallationRequest,
} from "./protocol.js";
import {
  UsersCommand,
  Artifact,
  ConnectionRequest,
  ControllerApi,
  DeploymentFailure,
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
import { projectSources } from "./source-map.js";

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
      const output = result.outputFiles?.find(
        ({ path }) => path === (options.outfile ?? "<stdout>")
      );

      const map = result.outputFiles?.find(
        ({ path }) => path === `${options.outfile}.map`
      );

      return output === undefined
        ? Effect.fail(
            new DeploymentFailure({ reason: "Build emitted no module" })
          )
        : Effect.succeed({
            code: output.text,
            inputs: Object.keys(result.metafile?.inputs ?? {}),
            map: map?.text,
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
  function* bundleRelease(module: string, root?: string) {
    if (effectPackage.version !== effectVersion) {
      return yield* new DeploymentFailure({
        reason: `Releases build against effect ${effectPackage.version}, but the instance shares effect ${effectVersion}. Install effect ${effectVersion} exactly.`,
      });
    }

    const sources = root === undefined ? undefined : projectSources(root);

    const { map, ...worker } = yield* bundle({
      conditions: ["workerd", "worker", "browser"],
      external: ["cloudflare:*", "node:*"],
      platform: "browser",
      ...(sources === undefined
        ? { plugins: [sharedImports] }
        : {
            outfile: sources.outfile,
            plugins: [sharedImports, sources.plugin],
            sourcemap: "external",
            sourcesContent: false,
          }),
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

    if (sources === undefined) {
      return worker;
    }

    if (map === undefined) {
      return yield* new DeploymentFailure({
        reason: "Build emitted no source map",
      });
    }

    const sourceMap = yield* sources
      .encode(map)
      .pipe(
        Effect.mapError(
          (cause) => new DeploymentFailure({ reason: String(cause) })
        )
      );

    return { ...worker, sourceMap };
  }
);

export const prepare = Effect.fn("Deployment.prepare")(function* prepare(
  release: ReleaseSource,
  root?: string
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

  const worker = yield* bundleRelease(release.module, root);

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
    sourceMap: "sourceMap" in worker ? worker.sourceMap : undefined,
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

const { deployments } = ControllerApi.groups;

const replayableDeployments = [
  deployments.endpoints.deploy.path,
  deployments.endpoints.deployPlatform.path,
  deployments.endpoints.install.path,
];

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
  Schedule.while(
    ({ duration, input: { request } }) =>
      !Duration.isZero(duration) &&
      (request.method === "GET" ||
        (request.method === "POST" &&
          replayableDeployments.some((path) => request.url.endsWith(path))))
  )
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

  const readDeployment = Effect.fn("Deployment.readDeployment")(
    function* readDeployment(deploymentId: string) {
      const api = yield* controller;

      return yield* api.deployments
        .get({ params: { deploymentId } })
        .pipe(Effect.catch(refused(`Reading deployment ${deploymentId}`)));
    }
  );

  const readHistory = Effect.fn("Deployment.readHistory")(
    function* readHistory() {
      const api = yield* controller;

      return yield* api.deployments
        .history()
        .pipe(Effect.catch(refused("Reading the deployment history")));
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
    disconnect,
    install: Effect.fn("Deployment.install")(function* install(
      payload: typeof InstallationRequest.Type
    ) {
      const api = yield* controller;

      return yield* api.deployments
        .install({ payload })
        .pipe(Effect.catch(refused("Installing bundle")));
    }),
    prepare,
    readConnections,
    readDeployment,
    readDeployments,
    readHistory,
    readItems,
    readResult,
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
