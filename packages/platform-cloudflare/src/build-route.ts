import type { BuildBatch, BuildSummary } from "@scwrap/deploy/protocol";
import {
  UserName,
  Artifact,
  BuildList,
  BuildLog,
  BuildsApi,
  BuildStatus,
  ConnectionList,
  connectionsDeclaration,
  connectionsFile,
  DeploymentState,
  DeploymentStatus,
  digest,
  effectVersion,
  maxRunDurationMillis,
  KeptSource,
  sdkVersion,
  sharedImportsOf,
  sharedModule,
} from "@scwrap/deploy/protocol";
import { deprecatedSharedExports } from "@scwrap/deploy/shared";
import {
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Result,
  Schema,
  Struct,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import {
  deployerCheckedBeforeRouting,
  deployerFailure,
  passThrough,
  serveApi,
} from "./api-host.js";
import { authorizedToken, isAdmin, may } from "./bearer.js";
import type { AccessToken } from "./bearer.js";
import {
  ConnectionRequirements,
  DeploymentError,
  requirementsKey,
} from "./deployment-service.js";
import { statusErrorResponse, unauthorized } from "./error-body.js";

interface Caller {
  readonly admin: boolean;
  readonly name: string;
  readonly owner: string;
  readonly user: string;
}

interface Submitter extends Omit<Caller, "owner"> {
  readonly owner?: string | undefined;
}

type BuildRecord = Pick<typeof BuildSummary.Type, "buildId"> &
  Partial<typeof BuildSummary.Type>;

interface BuildIndex {
  readonly list: () => Promise<readonly (typeof BuildSummary.Type)[]>;
  readonly record: (build: BuildRecord) => Promise<void>;
}

export interface BuildRoute {
  readonly builder: (request: Request) => Promise<Response>;
  readonly builds: BuildIndex;
  readonly controller: (request: Request) => Promise<Response>;
  readonly identify: (code: string) => Promise<SandboxIdentity>;
  readonly toolchain: string;
  readonly deployers: readonly AccessToken[];
  readonly sources: {
    readonly get: (key: string) => Promise<string | null>;
    readonly put: (
      key: string,
      value: string,
      metadata: Readonly<Record<string, string>>
    ) => Promise<void>;
  };
}

const Built = Schema.Struct({
  ...BuildStatus.fields,
  code: Schema.optionalKey(Schema.String),
  deploy: Schema.optionalKey(Schema.Boolean),
  force: Schema.optionalKey(Schema.Boolean),
});

interface SandboxIdentity {
  readonly id: string | null;
  readonly maxRunDuration: number | null;
  readonly requirements?: unknown;
  readonly revision: string | null;
}

const unavailable = (message: string) =>
  new DeploymentError({ message, status: 503 });

const call = (operation: () => Promise<Response>, what: string) =>
  Effect.tryPromise({
    catch: () => unavailable(`${what} did not answer`),
    try: operation,
  });

const json = <S extends Schema.Top & { readonly DecodingServices: never }>(
  response: Response,
  schema: S,
  what: string
) =>
  Effect.tryPromise({
    catch: () => unavailable(`${what} answered unreadable JSON`),
    // oxlint-disable-next-line typescript/promise-function-async -- json reads the response body, a Promise boundary.
    try: () => response.json(),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.mapError(() => unavailable(`${what} answered an unexpected body`))
  );

const deprecationWarning = (artifact: typeof Artifact.Type) => {
  const deprecated = [...sharedImportsOf(artifact.code)].filter((name) =>
    Object.hasOwn(deprecatedSharedExports, name)
  );

  return deprecated.length === 0
    ? ""
    : `Warning: ${artifact.id} imports ${deprecated.map((name) => `${name} (deprecated in @scwrap/deploy ${deprecatedSharedExports[name] ?? ""})`).join(", ")} from ${sharedModule}. A later platform removes them; rebuild against the replacement before upgrading.`;
};

const failed = (status: typeof BuildStatus.Type, diagnostics: string) =>
  Response.json(BuildStatus.make({ ...status, diagnostics, status: "failed" }));

const releaseOf = Effect.fn("Build.release")(function* releaseOf(
  route: BuildRoute,
  code: string
) {
  const loaded = yield* Effect.tryPromise({
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    try: route.identify.bind(undefined, code),
  }).pipe(Effect.mapError((reason) => `Loading the bundle failed: ${reason}`));

  if (loaded.id === null || loaded.revision === null) {
    return yield* Effect.fail(
      "The entry must export one Release as its default export: export default Deployment.worker({ ... })"
    );
  }

  if (
    loaded.maxRunDuration !== null &&
    !(
      loaded.maxRunDuration > 0 && loaded.maxRunDuration <= maxRunDurationMillis
    )
  ) {
    return yield* Effect.fail(
      `${loaded.id}: maxRunDuration must be more than 0 and at most ${maxRunDurationMillis / 60_000} minutes`
    );
  }

  const artifact = yield* Schema.decodeUnknownEffect(Artifact, {
    onExcessProperty: "error",
  })({
    code,
    digest: yield* digest(code).pipe(Effect.orDie),
    effectVersion,
    id: loaded.id,
    revision: loaded.revision,
    sdkVersion,
  }).pipe(Effect.mapError((issue) => `Invalid Release: ${issue.message}`));

  const requirements = yield* Schema.decodeUnknownEffect(
    Schema.UndefinedOr(ConnectionRequirements)
  )(loaded.requirements).pipe(
    Effect.mapError(() => "Invalid Release connection requirements")
  );

  return {
    artifact,
    requirements,
    warnings: [
      deprecationWarning(artifact),
      requirements === undefined
        ? "Warning: this platform cannot inspect Release connections."
        : "",
    ]
      .filter((warning) => warning !== "")
      .join("\n"),
  };
});

const inBucket = <A>(operation: () => PromiseLike<A>) =>
  Effect.tryPromise({
    catch: () => unavailable("The artifact bucket did not answer"),
    try: operation,
  });

interface Prepared {
  readonly buildId: string;
  readonly artifact: typeof Artifact.Type;
  readonly requirements: typeof ConnectionRequirements.Type | undefined;
}

const targetOwner = ({ owner, admin, user }: Submitter) =>
  owner ?? (admin ? null : user);

const selectChanges = (
  entries: readonly Prepared[],
  caller: Submitter,
  state: typeof DeploymentState.Type
) => {
  const targets = entries.map((entry) => ({
    ...entry,
    owner:
      targetOwner(caller) ??
      state.aliases?.[entry.artifact.id]?.split("/")[0] ??
      caller.user,
  }));

  const changed = [];
  const seen = new Set<string>();

  for (const target of targets) {
    const { artifact, owner } = target;
    const id = `${owner}/${artifact.id}`;

    if (seen.has(id)) {
      return statusErrorResponse(400, `Duplicate Release ${id}`);
    }

    seen.add(id);
    const installed = state.releases.find((release) => release.id === id);

    if (!may(caller, "deploy", id, installed?.sharing)) {
      return statusErrorResponse(
        403,
        `${id} belongs to ${owner} and is not shared for editing`
      );
    }

    if (installed?.digest !== artifact.digest) {
      changed.push(target);
    }
  }

  return { changed, targets };
};

const submitArtifacts = Effect.fn("Build.submitArtifacts")(
  function* submitArtifacts(
    route: BuildRoute,
    request: Request,
    entries: readonly Prepared[],
    caller: Submitter,
    force: boolean,
    deploymentId: string
  ) {
    const authorization = request.headers.get("authorization") ?? "";

    const send = (path: string, init: RequestInit = {}) =>
      call(
        // oxlint-disable-next-line typescript/promise-function-async -- the controller is a Durable Object stub, a Promise boundary.
        () =>
          route.controller(
            new Request(new URL(path, request.url).href, {
              ...init,
              headers: { authorization, "content-type": "application/json" },
            })
          ),
        "The deployment controller"
      );

    if (force && !caller.admin) {
      return statusErrorResponse(403, "Only an admin may force a deployment");
    }

    for (let attempt = 0; ; attempt += 1) {
      const state = yield* send("/deployments").pipe(
        Effect.flatMap((response) =>
          json(response, DeploymentState, "The deployment controller")
        )
      );

      const selection = selectChanges(entries, caller, state);

      if (selection instanceof Response) {
        return selection;
      }

      const { targets, changed } = selection;
      let response = yield* send(`/deployments/${deploymentId}`);

      if (response.status === 404) {
        if (changed.length === 0) {
          return {
            deployment: {
              generation: state.generation,
              status: "active" as const,
            },
            targets,
          };
        }

        if ((state.pendingDeploymentId ?? null) !== null && attempt < 3) {
          const pending = yield* send(
            `/deployments/${state.pendingDeploymentId}`
          );

          if (pending.status !== 200) {
            return pending;
          }

          continue;
        }

        for (const { artifact, requirements } of changed) {
          if (requirements !== undefined) {
            yield* inBucket(
              route.sources.put.bind(
                undefined,
                requirementsKey(artifact.digest),
                JSON.stringify(requirements),
                {}
              )
            );
          }
        }

        const artifacts = changed.map(({ artifact, owner }) => ({
          artifact,
          owner,
        }));

        response = yield* send("/deployments", {
          body: JSON.stringify({
            ...(entries.length === 1 ? artifacts[0] : { artifacts }),
            deploymentId,
            expectedGeneration: state.generation,
            force: force ? true : undefined,
          }),
          method: "POST",
        });

        if (response.status === 409 && attempt < 3) {
          const conflict = yield* json(
            response.clone(),
            Schema.Struct({ error: Schema.String }),
            "The deployment controller"
          );

          if (conflict.error === "Stale expectedGeneration") {
            continue;
          }
        }
      }

      if (response.status !== 200) {
        return response;
      }

      const deployment = Struct.pick(
        yield* json(response, DeploymentStatus, "The deployment controller"),
        ["deploymentId", "generation", "status"]
      );

      return { deployment, targets };
    }
  }
);

const Target = Schema.Struct({
  builderId: Schema.String.check(Schema.isPattern(/^[\w-]{1,128}$/u)),
  owner: Schema.NullOr(UserName),
  token: Schema.String,
  user: UserName,
});

const publicId = ({ builderId, owner, token, user }: typeof Target.Type) =>
  digest(JSON.stringify([builderId, owner, token, user])).pipe(
    Effect.orDie,
    Effect.map((hash) => `deploy-${hash.slice(0, 46)}`)
  );

const StagedSource = Schema.fromJsonString(
  Schema.Struct({
    entry: KeptSource.fields.entry,
    files: KeptSource.fields.files,
    owner: Schema.optionalKey(UserName),
    target: Schema.optionalKey(Target),
  })
);

const stagedSourceKey = (buildId: string) => `builds/${buildId}/source.json`;

const targetOf = Effect.fn("Build.target")(function* targetOf(
  route: BuildRoute,
  buildId: string
) {
  if (!buildId.startsWith("deploy-")) {
    return null;
  }

  const staged = yield* inBucket(
    route.sources.get.bind(undefined, stagedSourceKey(buildId))
  );

  if (staged === null) {
    return yield* new DeploymentError({
      message: "Unknown build",
      status: 404,
    });
  }

  const target = Option.getOrUndefined(
    Schema.decodeOption(StagedSource)(staged)
  )?.target;

  if (target === undefined || (yield* publicId(target)) !== buildId) {
    return yield* unavailable("Invalid deployment build staging");
  }

  return target;
});

const keepSource = Effect.fn("Build.keepSource")(
  function* keepSource(
    route: BuildRoute,
    buildId: string,
    artifact: typeof Artifact.Type,
    owner: string,
    deployedBy: string
  ) {
    const id = `${owner}/${artifact.id}`;
    const key = `sources/${id}/${artifact.digest}.json`;

    if ((yield* inBucket(route.sources.get.bind(undefined, key))) !== null) {
      return;
    }

    const staged = yield* inBucket(
      route.sources.get.bind(undefined, stagedSourceKey(buildId))
    );

    if (staged === null) {
      return;
    }

    const { entry, files } = yield* Schema.decodeEffect(StagedSource)(staged);
    const storedAt = yield* Clock.currentTimeMillis;

    const source = KeptSource.make({
      buildId,
      deployedBy,
      digest: artifact.digest,
      entry,
      files,
      id,
      revision: artifact.revision,
      storedAt,
    });

    yield* inBucket(
      route.sources.put.bind(undefined, key, JSON.stringify(source), {
        revision: artifact.revision,
        storedAt: String(storedAt),
      })
    );
  },
  Effect.ignore({ log: "Warn" })
);

const deployArtifacts = Effect.fn("Build.deploy")(function* deployArtifacts(
  route: BuildRoute,
  request: Request,
  entries: readonly Prepared[],
  caller: Submitter,
  force: boolean,
  deploymentId: string
) {
  const result = yield* submitArtifacts(
    route,
    request,
    entries,
    caller,
    force,
    deploymentId
  );

  if (result instanceof Response) {
    return result;
  }

  yield* Effect.forEach(
    result.targets,
    ({ buildId, artifact, owner }) =>
      keepSource(route, buildId, artifact, owner, caller.name),
    { concurrency: 4, discard: true }
  );

  return result.deployment;
});

const transitionOwner = Effect.fn("Build.transitionOwner")(
  function* transitionOwner(
    route: BuildRoute,
    request: Request,
    fallback: string,
    name: string
  ) {
    const response = yield* call(
      // oxlint-disable-next-line typescript/promise-function-async -- the controller is a Durable Object stub, a Promise boundary.
      () =>
        route.controller(
          new Request(new URL("/deployments", request.url).href, {
            headers: {
              authorization: request.headers.get("authorization") ?? "",
            },
          })
        ),
      "The deployment controller"
    );

    const { aliases } = yield* json(
      response,
      DeploymentState,
      "The deployment controller"
    );

    return aliases?.[name] === undefined
      ? fallback
      : aliases[name].slice(0, aliases[name].indexOf("/"));
  }
);

const settle = Effect.fn("Build.settle")(function* settle(
  route: BuildRoute,
  request: Request,
  response: Response,
  submitter: Submitter,
  target: typeof Target.Type | null,
  deployNow?: { readonly force: boolean }
) {
  if (response.status !== 200 && response.status !== 202) {
    return response;
  }

  const { code, ...built } = yield* json(response, Built, "The builder");

  const { deploy, force, ...result } =
    deployNow === undefined ? built : { ...built, deploy: true, ...deployNow };

  const status =
    target === null ? result : { ...result, buildId: yield* publicId(target) };

  if (status.status !== "passed" || code === undefined) {
    return Response.json(status, { status: response.status });
  }

  const release = yield* releaseOf(route, code).pipe(Effect.result);

  if (Result.isFailure(release)) {
    return failed(status, release.failure);
  }

  const { artifact, warnings } = release.success;

  const owner =
    target === null
      ? targetOwner(submitter)
      : (submitter.owner ?? target.owner);

  const caller: Caller = {
    ...submitter,
    owner:
      owner ??
      (yield* transitionOwner(
        route,
        request,
        target?.user ?? submitter.user,
        artifact.id
      )),
  };

  const scraper = {
    id: `${caller.owner}/${artifact.id}`,
    revision: artifact.revision,
  };

  const warned = { ...status, diagnostics: warnings };

  if (deploy !== true) {
    return Response.json({ ...warned, scraper });
  }

  const deployed = yield* deployArtifacts(
    route,
    request,
    [{ buildId: status.buildId, ...release.success }],
    caller,
    force === true,
    `build-${status.buildId}_${caller.owner}`
  );

  return deployed instanceof Response
    ? deployed
    : Response.json({ ...warned, deployment: deployed, scraper });
});

const DeployBuild = Schema.fromJsonString(
  Schema.Struct({
    force: Schema.optionalKey(Schema.Boolean),
    owner: Schema.optionalKey(UserName),
  })
);

const BuildBody = Schema.StructWithRest(
  Schema.Struct({
    entry: Schema.optionalKey(Schema.String),
    files: Schema.Record(Schema.String, Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Json)]
);

const submission = (text: string) => {
  const parsed = Option.getOrUndefined(
    Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(text)
  );

  const body = Schema.decodeUnknownOption(BuildBody)(parsed);

  if (Option.isNone(body)) {
    return { owner: undefined, source: undefined };
  }

  const { entry, files, owner, ...rest } = body.value;

  const original = Object.fromEntries(
    Object.entries(files).filter(([name]) => name !== connectionsFile)
  );

  const names = Object.keys(original).toSorted();

  return {
    owner,
    source: {
      entry: entry ?? (names.length === 1 ? names[0] : undefined),
      files: original,
      names,
      rest,
    },
  };
};

type Source = NonNullable<ReturnType<typeof submission>["source"]>;

const withConnections = Effect.fn("Build.connections")(
  function* withConnections(
    route: BuildRoute,
    request: Request,
    { entry, files, rest }: Source
  ) {
    const response = yield* call(
      // oxlint-disable-next-line typescript/promise-function-async -- the controller is a Durable Object stub, a Promise boundary.
      () =>
        route.controller(
          new Request(new URL("/connections", request.url).href, {
            headers: {
              authorization: request.headers.get("authorization") ?? "",
            },
          })
        ),
      "The deployment controller"
    );

    const list = yield* json(
      response,
      ConnectionList,
      "The deployment controller"
    );

    return JSON.stringify({
      ...rest,
      entry,
      files: { ...files, [connectionsFile]: connectionsDeclaration(list) },
    });
  }
);

const Answered = Schema.Struct({
  buildId: Schema.String,
  scraper: BuildStatus.fields.scraper,
  status: BuildStatus.fields.status,
});

const remember = Effect.fn("Build.remember")(function* remember(
  route: BuildRoute,
  response: Response,
  known: BuildRecord | Omit<BuildRecord, "buildId">
) {
  const answered =
    response.status === 200 || response.status === 202
      ? Option.getOrUndefined(
          yield* Effect.promise(
            // oxlint-disable-next-line typescript/promise-function-async -- json reads the response body, a Promise boundary.
            () => response.clone().json()
          ).pipe(Effect.map(Schema.decodeUnknownOption(Answered)))
        )
      : undefined;

  const buildId =
    answered?.buildId ?? ("buildId" in known ? known.buildId : undefined);

  if (
    buildId === undefined ||
    (answered === undefined && response.status !== 503)
  ) {
    return response;
  }

  const seen: BuildRecord = {
    ...known,
    buildId,
    status: answered?.status ?? "unavailable",
    updatedAt: yield* Clock.currentTimeMillis,
  };

  const build =
    answered?.scraper === undefined
      ? seen
      : { ...seen, scraper: answered.scraper };

  yield* Effect.tryPromise(
    // oxlint-disable-next-line typescript/promise-function-async -- the index lives in the controller Durable Object, a Promise boundary.
    () => route.builds.record(build)
  ).pipe(Effect.ignore);

  return response;
});

type Refreshed = Pick<typeof BuildSummary.Type, "scraper" | "status">;

const stateOf = (
  route: BuildRoute,
  response: Response
): Effect.Effect<Option.Option<Refreshed>> =>
  response.status === 503
    ? Effect.succeedSome<Refreshed>({ status: "unavailable" })
    : Effect.tryPromise(
        // oxlint-disable-next-line typescript/promise-function-async -- json reads the response body, a Promise boundary.
        () => response.json()
      ).pipe(
        Effect.map(Schema.decodeUnknownOption(Built)),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeedNone,
            onSome: ({ code, status }) =>
              status !== "passed" || code === undefined
                ? Effect.succeedSome<Refreshed>({ status })
                : releaseOf(route, code).pipe(
                    Effect.match({
                      onFailure: (): Refreshed => ({ status: "failed" }),
                      onSuccess: ({ artifact }): Refreshed => ({
                        scraper: {
                          id: artifact.id,
                          revision: artifact.revision,
                        },
                        status: "passed",
                      }),
                    }),
                    Effect.map(Option.some)
                  ),
          })
        ),
        Effect.orElseSucceed(() => Option.none<Refreshed>())
      );

const listBuilds = Effect.fn("Build.list")(function* listBuilds(
  route: BuildRoute,
  request: Request,
  headers: Headers,
  token: AccessToken,
  limit: number
) {
  const stored = yield* Effect.tryPromise({
    catch: () => unavailable("The build index did not answer"),
    // oxlint-disable-next-line typescript/promise-function-async -- the index lives in the controller Durable Object, a Promise boundary.
    try: () => route.builds.list(),
  });

  const recent = stored
    .filter((build) => isAdmin(token) || build.token === token.name)
    .toSorted((left, right) => right.submittedAt - left.submittedAt)
    .slice(0, limit);

  const builds = yield* Effect.forEach(
    recent,
    Effect.fnUntraced(function* refresh(build) {
      if (build.status !== "running") {
        return build;
      }

      const target = yield* targetOf(route, build.buildId).pipe(Effect.result);

      if (Result.isFailure(target)) {
        return { ...build, status: "unavailable" as const };
      }

      const builderId = target.success?.builderId ?? build.buildId;

      const status = yield* call(
        // oxlint-disable-next-line typescript/promise-function-async -- the builder is a service binding, a Promise boundary.
        () =>
          route.builder(
            new Request(new URL(`/builds/${builderId}`, request.url).href, {
              headers,
            })
          ),
        "The builder"
      ).pipe(
        Effect.flatMap((response) => stateOf(route, response)),
        Effect.orElseSucceed(() => Option.none<Refreshed>()),
        Effect.map(Option.filter((state) => state.status !== "running"))
      );

      if (Option.isNone(status)) {
        return build;
      }

      const updatedAt = yield* Clock.currentTimeMillis;
      const state = { ...status.value };

      if (state.scraper !== undefined && target.success !== null) {
        const owner =
          target.success.owner ??
          (yield* transitionOwner(
            route,
            request,
            target.success.user,
            state.scraper.id
          ));

        state.scraper = {
          ...state.scraper,
          id: `${owner}/${state.scraper.id}`,
        };
      }

      yield* Effect.tryPromise(
        // oxlint-disable-next-line typescript/promise-function-async -- the index lives in the controller Durable Object, a Promise boundary.
        () =>
          route.builds.record({
            ...state,
            buildId: build.buildId,
            updatedAt,
          })
      ).pipe(Effect.ignore);

      return { ...build, ...state, updatedAt };
    }),
    { concurrency: 5 }
  );

  return BuildList.make({ builds });
});

const stageSource = Effect.fn("Build.stageSource")(function* stageSource(
  route: BuildRoute,
  response: Response,
  { entry, files, rest }: Source,
  submitter: Submitter
) {
  if (response.status !== 200 && response.status !== 202) {
    return null;
  }

  if (entry === undefined) {
    if (rest.deploy === true) {
      return yield* unavailable("Cannot stage a deployment without an entry");
    }

    return null;
  }

  const { buildId } = yield* json(response.clone(), BuildStatus, "The builder");

  const { owner, name, user } = submitter;

  const target =
    rest.deploy === true
      ? {
          builderId: buildId,
          owner: targetOwner(submitter),
          token: name,
          user,
        }
      : null;

  const key = stagedSourceKey(
    target === null ? buildId : yield* publicId(target)
  );

  const source =
    owner === undefined ? { entry, files } : { entry, files, owner };

  const staged = Schema.encodeEffect(StagedSource)(
    target === null ? source : { entry, files, target }
  ).pipe(
    Effect.mapError(() => unavailable("Cannot stage the build source")),
    Effect.flatMap((value) =>
      inBucket(route.sources.put.bind(undefined, key, value, {}))
    )
  );

  if (target === null) {
    yield* Effect.ignore(staged, { log: "Warn" });

    return null;
  }

  yield* staged;

  return target;
});

const BuildCall = Context.Service<{
  readonly headers: Headers;
  readonly request: Request;
  readonly route: BuildRoute;
  readonly token: AccessToken;
}>("@scwrap/platform-cloudflare/BuildCall");

const forward = (
  current: typeof BuildCall.Service,
  url: string,
  init: RequestInit
) =>
  call(
    // oxlint-disable-next-line typescript/promise-function-async -- the builder is a service binding, a Promise boundary.
    () =>
      current.route.builder(
        new Request(url, { ...init, headers: current.headers })
      ),
    "The builder"
  );

const deployBatch = Effect.fn("Build.batch")(function* deployBatch(
  batch: typeof BuildBatch.Type
) {
  const current = yield* BuildCall;
  const { request, route, token } = current;

  const entries = yield* Effect.forEach(
    batch.buildIds,
    Effect.fnUntraced(function* prepare(buildId) {
      const response = yield* forward(
        current,
        new URL(`/builds/${buildId}`, request.url).href,
        { method: "GET" }
      );

      if (response.status !== 200) {
        return yield* new DeploymentError({
          message: `Build ${buildId} is not available`,
          status: response.status === 404 ? 404 : 503,
        });
      }

      const built = yield* json(response, Built, "The builder");

      if (
        built.status !== "passed" ||
        built.code === undefined ||
        built.buildId !== buildId ||
        built.deploy === true
      ) {
        return yield* new DeploymentError({
          message: `Expected a passed check for ${buildId}`,
          status: 400,
        });
      }

      const release = yield* releaseOf(route, built.code).pipe(
        Effect.mapError(
          (message) => new DeploymentError({ message, status: 400 })
        )
      );

      return { buildId, ...release };
    }),
    { concurrency: 4 }
  );

  const hash = yield* digest(
    JSON.stringify([token.name, token.user, batch])
  ).pipe(Effect.orDie);

  const result = yield* deployArtifacts(
    route,
    request,
    entries,
    { ...token, owner: batch.owner },
    batch.force === true,
    `batch-${hash}`
  );

  return passThrough(
    result instanceof Response ? result : Response.json(result)
  );
});

const builtFor = Effect.fn("Build.get")(function* builtFor(
  buildId: string,
  deployNow?: typeof DeployBuild.Type
) {
  const current = yield* BuildCall;
  const { request, route, token } = current;

  const target = yield* targetOf(route, buildId);

  const response = yield* forward(
    current,
    new URL(
      `/builds/${encodeURIComponent(target?.builderId ?? buildId)}`,
      request.url
    ).href,
    { method: "GET" }
  );

  const staged =
    target !== null || deployNow !== undefined
      ? null
      : yield* inBucket(
          route.sources.get.bind(undefined, stagedSourceKey(buildId))
        );

  const owner =
    staged === null
      ? deployNow?.owner
      : (yield* Schema.decodeEffect(StagedSource)(staged).pipe(
          Effect.mapError(() => unavailable("Invalid build staging"))
        )).owner;

  const settled = yield* settle(
    route,
    request,
    response,
    { ...token, owner },
    target,
    deployNow === undefined ? undefined : { force: deployNow.force === true }
  );

  return passThrough(
    yield* remember(
      route,
      settled,
      deployNow === undefined ? { buildId } : { buildId, deploy: true }
    )
  );
});

const deployBuilt = Effect.fn("Build.deployBuilt")(function* deployBuilt(
  buildId: string
) {
  const { request } = yield* BuildCall;

  const body = yield* Effect.tryPromise({
    catch: () =>
      new DeploymentError({ message: "Unreadable deploy body", status: 400 }),
    try: request.text.bind(request),
  });

  const options = yield* Schema.decodeUnknownEffect(DeployBuild)(
    body === "" ? "{}" : body
  ).pipe(
    Effect.mapError(
      () =>
        new DeploymentError({
          message: 'The body is { "force"?: boolean, "owner"?: string }',
          status: 400,
        })
    )
  );

  return yield* builtFor(buildId, options);
});

const submitBuild = Effect.fn("Build.submit")(function* submitBuild() {
  const current = yield* BuildCall;
  const { request, route, token } = current;

  const submitted = yield* Effect.tryPromise({
    catch: () =>
      new DeploymentError({ message: "Unreadable build body", status: 400 }),
    try: request.text.bind(request),
  });

  const { owner, source } = submission(submitted);

  if (owner !== undefined && !Schema.is(UserName)(owner)) {
    return passThrough(statusErrorResponse(400, "Invalid build owner"));
  }

  const body =
    source === undefined
      ? submitted
      : yield* withConnections(route, request, source);

  const response = yield* forward(current, request.url, {
    body,
    method: "POST",
  });

  const submitter = { ...token, owner };

  const target =
    source === undefined
      ? null
      : yield* stageSource(route, response, source, submitter);

  const settled = yield* settle(route, request, response, submitter, target);

  if (
    source === undefined ||
    !Schema.is(Schema.UndefinedOr(Schema.Boolean))(source.rest.deploy)
  ) {
    return passThrough(settled);
  }

  return passThrough(
    yield* remember(route, settled, {
      deploy: source.rest.deploy === true,
      entry: source.entry ?? null,
      files: source.names,
      submittedAt: yield* Clock.currentTimeMillis,
      token: token.name,
    })
  );
});

const BuildHandlers = HttpApiBuilder.group(BuildsApi, "builds", (handlers) =>
  handlers
    .handle("list", ({ query }) =>
      Effect.gen(function* list() {
        const limit = query.limit ?? 20;

        if (limit < 1 || limit > 100) {
          return yield* deployerFailure(
            new DeploymentError({
              message: "limit is a whole number from 1 to 100",
              status: 400,
            })
          );
        }

        const { headers, request, route, token } = yield* BuildCall;

        return yield* listBuilds(route, request, headers, token, limit);
      }).pipe(Effect.catchTag("DeploymentError", deployerFailure))
    )
    .handleRaw("submit", () =>
      submitBuild().pipe(Effect.catchTag("DeploymentError", deployerFailure))
    )
    .handle("batch", ({ payload }) =>
      deployBatch(payload).pipe(
        Effect.catchTag("DeploymentError", deployerFailure)
      )
    )
    .handle("get", ({ params }) =>
      builtFor(params.buildId).pipe(
        Effect.catchTag("DeploymentError", deployerFailure)
      )
    )
    .handle("log", ({ params: { buildId } }) =>
      Effect.gen(function* log() {
        const current = yield* BuildCall;
        const target = yield* targetOf(current.route, buildId);

        const url =
          target === null
            ? current.request.url
            : new URL(`/builds/${target.builderId}/log`, current.request.url)
                .href;

        const response = yield* forward(current, url, { method: "GET" });

        return passThrough(
          target === null || response.status !== 200
            ? response
            : Response.json({
                ...(yield* json(response, BuildLog, "The builder")),
                buildId,
              })
        );
      }).pipe(Effect.catchTag("DeploymentError", deployerFailure))
    )
    .handleRaw("deploy", ({ params }) =>
      deployBuilt(params.buildId).pipe(
        Effect.catchTag("DeploymentError", deployerFailure)
      )
    )
);

const buildsApp = Effect.runSync(
  Effect.scoped(
    HttpRouter.toHttpEffect(
      HttpApiBuilder.layer(BuildsApi).pipe(
        Layer.provide(
          BuildHandlers.pipe(Layer.provide(deployerCheckedBeforeRouting))
        ),
        Layer.provide(HttpServer.layerServices)
      )
    )
  )
);

export const serveBuildRequest = Effect.fn("serveBuildRequest")(
  function* serveBuildRequest(route: BuildRoute, request: Request) {
    const token = yield* authorizedToken(request, route.deployers);

    if (Option.isNone(token)) {
      return unauthorized();
    }

    const headers = new Headers(request.headers);

    headers.delete("authorization");
    headers.set("x-scwrap-toolchain", route.toolchain);

    return yield* serveApi(buildsApp, request, (kind) =>
      statusErrorResponse(
        400,
        kind === "Payload"
          ? "Invalid build batch"
          : "limit is a whole number from 1 to 100"
      )
    ).pipe(
      Effect.provideService(BuildCall, {
        headers,
        request,
        route,
        token: token.value,
      })
    );
  }
);
