import {
  BundlePackage,
  InstallationRequest,
  SourceMaps,
  maxRunDurationMillis,
  validateBundle,
} from "@scwrap/deploy/protocol";
import type { InstallCommand } from "@scwrap/deploy/protocol";
import { Effect, Schema } from "effect";

import { DeploymentError, deploymentDigest } from "./deployment-service.js";
import type { Caller, DeploymentService } from "./deployment-service.js";

const invalid = (message: string) =>
  new DeploymentError({ message, status: 400 });

const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  text: string
) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema), {
    onExcessProperty: "error",
  })(text).pipe(
    Effect.mapError(() => invalid("Invalid installation or bundle manifest"))
  );

const validate = (bundle: typeof BundlePackage.Type) =>
  validateBundle(bundle).pipe(Effect.mapError(({ reason }) => invalid(reason)));

const hashes = (pkg: typeof BundlePackage.Type) =>
  new Map(pkg.bundles.map(({ path, artifact }) => [path, artifact.digest]));

export const checkUpdate = Effect.fn("Installation.check")(
  function* checkUpdate(service: DeploymentService, name: string) {
    const installed = yield* service.installation(name);

    if (installed?.source === undefined) {
      return yield* invalid("Install a GitHub Release first");
    }

    const current = installed.source.commit;
    const next = yield* service.sources.check(name, current);

    if (next === null) {
      return { changed: [], current, latest: null };
    }

    const candidate = yield* decode(BundlePackage, next.package);
    yield* validate(candidate);
    const before = hashes(installed.package);
    const after = hashes(candidate);
    const paths = new Set([...before.keys(), ...after.keys()]);

    const changed = [...paths]
      .filter((path) => before.get(path) !== after.get(path))
      .toSorted();

    return { changed, current, latest: next.commit };
  }
);

export type Identify = (code: string) => Promise<{
  readonly id: string | null;
  readonly maxRunDuration: number | null;
  readonly revision: string | null;
}>;

interface Target {
  readonly service: DeploymentService;
  readonly identify: Identify | undefined;
}

const activate = Effect.fn("Installation.activate")(function* activate(
  { service, identify }: Target,
  command: typeof InstallCommand.Type,
  caller: Caller
) {
  if (identify === undefined) {
    return yield* new DeploymentError({
      message: "Release sandbox unavailable",
      status: 503,
    });
  }

  yield* validate(command.package);

  for (const { path, artifact } of command.package.bundles) {
    const loaded = yield* Effect.tryPromise({
      catch: () => invalid(`Cannot load ${path} in the sandbox`),
      try: identify.bind(undefined, artifact.code),
    });

    if (
      loaded.id !== artifact.id ||
      loaded.revision !== artifact.revision ||
      (loaded.maxRunDuration !== null &&
        !(
          loaded.maxRunDuration > 0 &&
          loaded.maxRunDuration <= maxRunDurationMillis
        ))
    ) {
      return yield* invalid(`Invalid release metadata for ${path}`);
    }
  }

  return yield* service.deploy(JSON.stringify(command), caller);
});

export const install = Effect.fn("Installation.install")(function* install(
  target: Target,
  text: string,
  caller: Caller
) {
  const command = yield* decode(InstallationRequest, text);

  if ("rollbackInstallation" in command) {
    return yield* target.service.deploy(JSON.stringify(command), caller);
  }

  if ("package" in command) {
    return yield* activate(target, command, caller);
  }

  const { commit, ...fields } = command;
  const { sources } = target.service;
  const repository = yield* sources.repository(fields.installation);
  const asset = yield* sources.release(fields.installation, commit);

  return yield* activate(
    target,
    {
      ...fields,
      package: yield* decode(BundlePackage, asset),
      source: { commit, repository },
    },
    caller
  );
});

export const actionDeploy = Effect.fn("Installation.action")(
  function* actionDeploy(
    target: Target,
    request: Request,
    body: Effect.Effect<string, DeploymentError>
  ) {
    const { service } = target;
    const authorization = request.headers.get("authorization");

    if (authorization?.startsWith("Bearer ") !== true) {
      return yield* new DeploymentError({
        message: "Unauthorized",
        status: 401,
      });
    }

    const repository = request.headers.get("x-scwrap-repository") ?? "";
    const commit = request.headers.get("x-scwrap-commit") ?? "";

    const installation = yield* service.sources.authorize(
      authorization.slice(7),
      repository,
      request.method === "GET" ? undefined : commit
    );

    if (request.method === "GET") {
      return { generation: (yield* service.catalog()).generation };
    }

    const generation = request.headers.get("x-scwrap-generation");

    if (
      request.method !== "POST" ||
      generation === null ||
      !/^(?:null|[a-f0-9]{64})$/u.test(generation)
    ) {
      return yield* invalid("POST with the expected generation required");
    }

    const payload = yield* decode(
      Schema.Union([
        BundlePackage,
        Schema.Struct({ package: BundlePackage, sourceMaps: SourceMaps }),
      ]),
      yield* body
    );

    const deploymentId = yield* deploymentDigest(
      JSON.stringify([installation, commit, generation])
    );

    return yield* activate(
      target,
      {
        deploymentId,
        expectedGeneration: generation === "null" ? null : generation,
        installation,
        ...("package" in payload ? payload : { package: payload }),
        source: {
          commit,
          repository: yield* service.sources.repository(installation),
        },
      },
      {
        admin: false,
        githubSource: installation,
        name: `github:${installation}`,
        user: installation,
      }
    );
  }
);
