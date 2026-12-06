import {
  Artifact,
  BuildStatus,
  ConnectionList,
  connectionsDeclaration,
  connectionsFile,
  DeploymentState,
  DeploymentStatus,
  digest,
  effectVersion,
  maxRunDurationMillis,
  sdkVersion,
  sharedImportsOf,
  sharedModule,
} from "@scwrap/deploy/protocol";
import { deprecatedSharedExports } from "@scwrap/deploy/shared";
import { Effect, Option, Result, Schema, Struct } from "effect";

import { authorizedToken, deploysAny } from "./bearer.js";
import type { AccessToken } from "./bearer.js";
import { DeploymentError } from "./deployment-service.js";
import { statusErrorResponse, unauthorized } from "./error-body.js";

export interface BuildRoute {
  readonly builder: (request: Request) => Promise<Response>;
  readonly controller: (request: Request) => Promise<Response>;
  readonly identify: (code: string) => Promise<SandboxIdentity>;
  readonly toolchain: string;
  readonly deployers: readonly AccessToken[];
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

  return {
    artifact,
    warnings: [deprecationWarning(artifact)]
      .filter((warning) => warning !== "")
      .join("\n"),
  };
});

const deployArtifact = Effect.fn("Build.deploy")(function* deployArtifact(
  route: BuildRoute,
  request: Request,
  buildId: string,
  artifact: typeof Artifact.Type,
  force: boolean
) {
  const authorization = request.headers.get("authorization") ?? "";
  const deploymentId = `build-${buildId}`;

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

  const existing = yield* send(`/deployments/${deploymentId}`);

  if (existing.status !== 404) {
    return existing;
  }

  const state = yield* send("/deployments").pipe(
    Effect.flatMap((response) =>
      json(response, DeploymentState, "The deployment controller")
    )
  );

  if (
    (state.pendingDeploymentId ?? null) === null &&
    state.releases.some(
      (release) =>
        release.id === artifact.id && release.digest === artifact.digest
    )
  ) {
    return { generation: state.generation };
  }

  return yield* send("/deployments", {
    body: JSON.stringify({
      artifact,
      deploymentId,
      expectedGeneration: state.generation,
      force: force ? true : undefined,
    }),
    method: "POST",
  });
});

const settle = Effect.fn("Build.settle")(function* settle(
  route: BuildRoute,
  request: Request,
  response: Response,
  deployNow?: { readonly force: boolean }
) {
  if (response.status !== 200) {
    return response;
  }

  const { code, ...built } = yield* json(response, Built, "The builder");

  const { deploy, force, ...status } =
    deployNow === undefined ? built : { ...built, deploy: true, ...deployNow };

  if (status.status !== "passed" || code === undefined) {
    return Response.json(status);
  }

  const release = yield* releaseOf(route, code).pipe(Effect.result);

  if (Result.isFailure(release)) {
    return failed(status, release.failure);
  }

  const { artifact, warnings } = release.success;
  const scraper = { id: artifact.id, revision: artifact.revision };
  const warned = { ...status, diagnostics: warnings };

  if (deploy !== true) {
    return Response.json({ ...warned, scraper });
  }

  const deployed = yield* deployArtifact(
    route,
    request,
    status.buildId,
    artifact,
    force === true
  );

  if (!(deployed instanceof Response)) {
    return Response.json({
      ...warned,
      deployment: { generation: deployed.generation, status: "active" },
      scraper,
    });
  }

  if (deployed.status !== 200) {
    return deployed;
  }

  return Response.json({
    ...warned,
    deployment: Struct.pick(
      yield* json(deployed, DeploymentStatus, "The deployment controller"),
      ["deploymentId", "generation", "status"]
    ),
    scraper,
  });
});

const DeployBuild = Schema.fromJsonString(
  Schema.Struct({ force: Schema.optionalKey(Schema.Boolean) })
);

const BuildBody = Schema.fromJsonString(
  Schema.StructWithRest(
    Schema.Struct({
      entry: Schema.optionalKey(Schema.String),
      files: Schema.Record(Schema.String, Schema.String),
    }),
    [Schema.Record(Schema.String, Schema.Json)]
  )
);

const withConnections = Effect.fn("Build.connections")(
  function* withConnections(route: BuildRoute, request: Request, body: string) {
    const parsed = Schema.decodeUnknownOption(BuildBody)(body);

    if (Option.isNone(parsed)) {
      return body;
    }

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

    const { entry, files } = parsed.value;
    const names = Object.keys(files).filter((name) => name !== connectionsFile);

    return JSON.stringify({
      ...parsed.value,
      entry: entry ?? (names.length === 1 ? names[0] : undefined),
      files: { ...files, [connectionsFile]: connectionsDeclaration(list) },
    });
  }
);

export const serveBuildRequest = Effect.fn("serveBuildRequest")(
  function* serveBuildRequest(
    route: BuildRoute,
    request: Request
  ): Effect.fn.Return<Response, DeploymentError> {
    const token = yield* authorizedToken(request, route.deployers);

    if (Option.isNone(token)) {
      return unauthorized();
    }

    if (!deploysAny(token.value)) {
      return statusErrorResponse(403, "This token may not deploy any Scraper");
    }

    const headers = new Headers(request.headers);

    headers.delete("authorization");
    headers.set("x-scwrap-toolchain", route.toolchain);

    const deployed = /^\/builds\/(?<buildId>[\w-]{1,128})\/deploy$/u.exec(
      new URL(request.url).pathname
    )?.groups?.buildId;

    if (request.method === "POST" && deployed !== undefined) {
      const body = yield* Effect.tryPromise({
        catch: () =>
          new DeploymentError({
            message: "Unreadable deploy body",
            status: 400,
          }),
        try: request.text.bind(request),
      });

      const { force } = yield* Schema.decodeUnknownEffect(DeployBuild)(
        body === "" ? "{}" : body
      ).pipe(
        Effect.mapError(
          () =>
            new DeploymentError({
              message: 'The body is { "force"?: boolean }',
              status: 400,
            })
        )
      );

      const response = yield* call(
        // oxlint-disable-next-line typescript/promise-function-async -- the builder is a service binding, a Promise boundary.
        () =>
          route.builder(
            new Request(new URL(`/builds/${deployed}`, request.url).href, {
              headers,
              method: "GET",
            })
          ),
        "The builder"
      );

      return yield* settle(route, request, response, { force: force === true });
    }

    if (request.method !== "POST") {
      const response = yield* call(
        // oxlint-disable-next-line typescript/promise-function-async -- the builder is a service binding, a Promise boundary.
        () =>
          route.builder(
            new Request(request.url, { headers, method: request.method })
          ),
        "The builder"
      );

      return yield* settle(route, request, response);
    }

    const submitted = yield* Effect.tryPromise({
      catch: () =>
        new DeploymentError({ message: "Unreadable build body", status: 400 }),
      try: request.text.bind(request),
    });

    const body = yield* withConnections(route, request, submitted);

    const response = yield* call(
      // oxlint-disable-next-line typescript/promise-function-async -- the builder is a service binding, a Promise boundary.
      () =>
        route.builder(
          new Request(request.url, { body, headers, method: "POST" })
        ),
      "The builder"
    );

    return yield* settle(route, request, response);
  },
  Effect.catchTag("DeploymentError", ({ message, status }) =>
    Effect.succeed(statusErrorResponse(status, message))
  )
);
