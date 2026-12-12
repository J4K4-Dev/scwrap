import { ErrorBody } from "@scwrap/client/protocol";
import {
  BuildBatch,
  BuildDeployment,
  BuildList,
  BuildLog,
  BuildRequest,
  BuildsApi,
  BuildStatus,
  ConnectionEntry,
  ConnectionLink,
  ConnectionList,
  ConnectionName,
  ConnectionProvider,
  ControllerApi,
  connectionsFile,
  DeploymentHistory,
  DeploymentState,
  DeploymentStatus,
  Sharing,
  TokenLink,
  UserList,
  UserName,
} from "@scwrap/deploy/protocol";
import type { RemovalCommand, RollbackCommand } from "@scwrap/deploy/protocol";
import {
  Cause,
  Effect,
  Layer,
  Option,
  Predicate,
  Schema,
  Stream,
} from "effect";
import type { Types } from "effect";
import { McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { Sse } from "effect/encoding";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { HttpApiClient } from "effect/http-api";

import { authorizedToken } from "./bearer.js";
import { serveBuildRequest } from "./build-route.js";
import type { BuildRoute } from "./build-route.js";
import { McpFailure, runInstructions, serveMcp } from "./instance-mcp.js";
import { scraperGuide } from "./scraper-guide.js";

const answers = { failure: McpFailure, failureMode: "return" } as const;

const source = {
  entry: BuildRequest.fields.entry,
  files: BuildRequest.fields.files,
};

const buildId = Schema.String.check(Schema.isPattern(/^[\w-]{1,128}$/u));

const deploymentId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{1,100}$/u)
);

const scraperId = Schema.String.check(
  Schema.isPattern(
    /^(?:[a-z0-9][a-z0-9-]{0,38}\/)?[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u
  )
).annotate({
  description:
    "The Scraper's ID, <owner>/<name>, such as christof/sa-transfers or scwrap/earthquakes for an instance Scraper",
});

const ownerParameter = Schema.optionalKey(
  UserName.annotate({
    description:
      "Whose prefix the Scraper goes under; your own user unless given. Admins pass scwrap for an instance Scraper. Deploying under someone else's prefix needs their Scraper shared for editing.",
  })
);

const buildTimes =
  "A warm build takes about 10 seconds and a cold one up to a minute, so a cold build still answers status running after the 20-second wait: call get_build with its buildId about every 10 seconds, and get_build_log to see which step it is on. An error with code unavailable means the build service failed, not the source; submit the same files again to start a new build.";

const command = {
  deploymentId: Schema.optionalKey(
    deploymentId.annotate({
      description:
        "Optional. Your own idempotency key for this command, not a build or deployment to act on: calling again with the same deploymentId returns that deployment instead of submitting the command again. Without it, a repeated call after a lost answer may run the command twice.",
    })
  ),
  force: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Stop the instance's active Runs first instead of letting them finish. Needs the admin token.",
    })
  ),
  scraperId,
};

const commandNote =
  "The answer is the deployment's status; while it is pending, poll get_deployment with its deploymentId.";

const tools = Toolkit.make(
  Tool.make("get_authoring_guide", {
    description:
      "Read how to write a Scraper this instance builds: Scraper.make, Scraper.layer, Download, Deployment.worker with its revision and maxRunDuration, the proxy, browser, AI and Firecrawl Capabilities with the connection each needs, the imports a file may use, how long builds take, and a complete one-file example. Read it before writing a Scraper's source.",
    success: Schema.String,
  }).annotate(Tool.Readonly, true),
  Tool.make("check_scraper", {
    ...answers,
    description: `Typecheck and bundle a Scraper on the instance without deploying it. files maps relative .ts paths to their source: the Release file, whose default export is Deployment.worker({ ... }), plus every local file it imports by relative path. Name the Release file as entry when there is more than one file. get_authoring_guide lists the imports a file may use. A passed build names the Release's scraper id and revision, and deploy_build deploys it by its buildId; a failed one carries the TypeScript diagnostics. ${buildTimes}`,
    parameters: Schema.Struct(source),
    success: BuildStatus,
  }).annotate(Tool.Readonly, true),
  Tool.make("deploy_batch", {
    ...answers,
    description: `Deploy several passed check_scraper builds together in production. Supply one buildId per distinct Scraper in buildIds. Choose a fresh batchId for each deployment and reuse it with the same arguments on retry. Only admins may set force to stop active Runs. ${commandNote}`,
    parameters: BuildBatch,
    success: BuildDeployment,
  })
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.Destructive, true),
  Tool.make("deploy_build", {
    ...answers,
    description: `Deploy the Release a passed check_scraper or deploy_scraper build bundled, by its buildId, without uploading or building the source again, replacing the installed Release with the same scraper id. A build still running answers status running: call deploy_build again with the same buildId once get_build shows it passed. A failed build deploys nothing. Calling again with the same buildId never deploys it twice. ${commandNote}`,
    parameters: Schema.Struct({
      buildId,
      force: command.force,
      owner: ownerParameter,
    }),
    success: BuildStatus,
  })
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.Destructive, true),
  Tool.make("deploy_scraper", {
    ...answers,
    description: `Build a Scraper like check_scraper and deploy the Release it built, replacing the installed Release with the same scraper id. The Release file's Scraper name goes under your own prefix, <user>/<name>, unless owner says otherwise; a new Scraper is private until share_scraper shares it. Status running, or a deployment whose status is pending, means poll get_build with its buildId until the build failed or its deployment is active: a running build deploys on the first get_build that sees it pass. Calling again with the same files returns the same build and never deploys it twice. ${buildTimes}`,
    parameters: Schema.Struct({
      ...source,
      force: command.force,
      owner: ownerParameter,
    }),
    success: BuildStatus,
  })
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.Destructive, true),
  Tool.make("get_build", {
    ...answers,
    description:
      "Read a build by buildId: running, passed or failed with its diagnostics, the Release's scraper id and revision, and for a deploying build its deployment. Polling a passed deploying build hands it to the deployment controller if it has not been yet.",
    parameters: Schema.Struct({ buildId }),
    success: BuildStatus,
  }).annotate(Tool.Readonly, true),
  Tool.make("get_build_log", {
    ...answers,
    description:
      "Read a build's log by buildId: each step with the seconds since the build reached its build checker (waiting for the builds ahead of it, waiting for the container, toolchain probe and unpack, the import check, the typecheck, the bundle and its size), the bundler's warnings, and for a build the service broke, the step it stopped in and why. While the build runs it shows the steps so far; a build that has not reached the container yet says so. status is running, passed, failed or unavailable (the build service failed), and diagnostics are the TypeScript diagnostics of a finished build.",
    parameters: Schema.Struct({ buildId }),
    success: BuildLog,
  }).annotate(Tool.Readonly, true),
  Tool.make("list_builds", {
    ...answers,
    description:
      "List this token's recent builds, newest first (the admin token sees every token's): buildId, status (running, passed, failed or unavailable when the build service failed), deploy, entry, files, the scraper id and revision once a read of the build named them, token, and submittedAt and updatedAt in epoch milliseconds. The instance keeps the 200 newest builds. get_build_log reads one's log.",
    parameters: Schema.Struct({
      limit: Schema.optionalKey(
        Schema.Int.check(
          Schema.isBetween({ maximum: 100, minimum: 1 })
        ).annotate({
          description: "How many builds to list, 1 to 100; 20 unless given.",
        })
      ),
    }),
    success: BuildList,
  }).annotate(Tool.Readonly, true),
  Tool.make("remove_scraper", {
    ...answers,
    description: `Remove an installed Release from the instance by its scraper id. Its stored results stay. ${commandNote}`,
    parameters: Schema.Struct(command),
    success: DeploymentStatus,
  }).annotate(Tool.Destructive, true),
  Tool.make("rollback_scraper", {
    ...answers,
    description: `Reinstall a Release that a later deploy replaced: the latest one, or the latest with the given revision. deployment_history lists the targets. ${commandNote}`,
    parameters: Schema.Struct({
      ...command,
      revision: Schema.optionalKey(Schema.NonEmptyString),
    }),
    success: DeploymentStatus,
  }).annotate(Tool.Destructive, true),
  Tool.make("list_deployments", {
    ...answers,
    description:
      "Read the instance's deployment state: the generation, the platformDigest, a pendingDeploymentId, every installed Release with its id, revision, digest, deployedAt (epoch milliseconds), deploymentId and deployedBy (null when unrecorded), and activeRuns, the active Runs per Scraper (null when the release Worker does not answer).",
    success: DeploymentState,
  }).annotate(Tool.Readonly, true),
  Tool.make("get_deployment", {
    ...answers,
    description:
      "Read a deployment by deploymentId, such as the one a deploying build names: pending or active, the generation it installs and its Worker versionId. Reading reconciles a pending deployment with Cloudflare.",
    parameters: Schema.Struct({ deploymentId }),
    success: DeploymentStatus,
  }).annotate(Tool.Readonly, true),
  Tool.make("list_connections", {
    ...answers,
    description:
      'Read the connections this token\'s Releases can use: each provider\'s key the instance holds, with provider, name, owner, shared, keySet and keySetAt, never the key. keySet true means the connection holds a key; false means it has none, as browser-run never needs one and a self-hosted Firecrawl may not; null means the instance cannot tell. keySetAt is when the key was stored, in milliseconds since the epoch, null if stored before the instance recorded it. A Run uses the personal connection of whoever deployed its Release, else the shared one with the requested name. A Layer such as browserUse({ connection: "name" }) asks for a name, "default" unless given; a name this token cannot reach fails the build\'s typecheck. create_connection adds or changes one.',
    success: ConnectionList,
  }).annotate(Tool.Readonly, true),
  Tool.make("create_connection", {
    ...answers,
    description:
      "Add a connection, or change one by naming an existing one, which replaces its key and settings. The key never passes through this call: the answer carries a url, valid for 30 minutes and usable once, where the person who holds the key enters it. Give them the url, then call get_connection_request with the requestId until status is connected or expired. A provider without a key, browser-run, connects at once with status connected. settings are the provider's other values: url for a self-hosted Firecrawl, account (required) for workers-ai, groups, hostname or port for apify-proxy. shared: true lets every token's Releases use it and needs the admin token.",
    parameters: Schema.Struct({
      name: Schema.optionalKey(
        ConnectionName.annotate({
          description:
            "The connection's name; without it default, then default-2, default-3 and so on. Naming an existing connection of this token replaces it once the key is entered.",
        })
      ),
      provider: ConnectionProvider,
      settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      shared: Schema.optionalKey(Schema.Boolean),
    }),
    success: ConnectionLink,
  }),
  Tool.make("get_connection_request", {
    ...answers,
    description:
      "Read a create_connection request by requestId: pending with its url while the person has not entered the key, connected with the stored connection, whose keySet and keySetAt confirm the key is held, or expired.",
    parameters: Schema.Struct({ requestId: Schema.NonEmptyString }),
    success: ConnectionLink,
  }).annotate(Tool.Readonly, true),
  Tool.make("remove_connection", {
    ...answers,
    description:
      "Remove a connection and its key by provider and name. Releases that used it switch on their next call, to the shared connection of that name or to none. owner removes another token's connection, which only the admin token may.",
    parameters: Schema.Struct({
      name: ConnectionName,
      owner: Schema.optionalKey(Schema.NonEmptyString),
      provider: ConnectionProvider,
    }),
    success: ConnectionEntry,
  }).annotate(Tool.Destructive, true),
  Tool.make("share_scraper", {
    ...answers,
    description: `Set who may use a Scraper you own: private (only you and admins), run (everyone on the instance may see and run it) or edit (everyone may also deploy, roll back and remove it). A shared Scraper runs only on shared connections, never on its owner's own keys, so sharing fails with no_shared_connection when one of its connections has no shared counterpart; an admin shares one with create_connection shared: true. scwrap/ Scrapers stay runnable by everyone and editable by admins. ${commandNote}`,
    parameters: Schema.Struct({
      deploymentId: command.deploymentId,
      scraperId,
      sharing: Sharing,
    }),
    success: DeploymentStatus,
  }).annotate(Tool.Destructive, true),
  Tool.make("fork_scraper", {
    ...answers,
    description: `Copy a Scraper you may run, such as scwrap/flashscore, into your own prefix as a private Scraper with the same name, christof/flashscore, to change it for yourself. The fork runs the same Release at once, on your own connections and then the shared ones, and records which Scraper and Release it came from; list_deployments shows it as forkedFrom. Read its source with get_scraper_source on the fork's ID, edit it, and deploy it with deploy_scraper: your build lands on the fork, never on the original. Calling it again while you have that fork of the same Release answers success and changes nothing; it fails when the fork's ID is taken by another Scraper or Release, or no source is kept for the original. ${commandNote}`,
    parameters: Schema.Struct({
      deploymentId: command.deploymentId,
      scraperId,
    }),
    success: DeploymentStatus,
  }),
  Tool.make("list_users", {
    ...answers,
    description:
      "Read who you are (user and token) and the instance's users with their token names, never the tokens; a non-admin sees only themselves.",
    success: UserList,
  }).annotate(Tool.Readonly, true),
  Tool.make("add_user", {
    ...answers,
    description:
      "Admin only. Add a person as a user and make their first token, <name>/default. The answer carries a url, valid for 24 hours and usable once, that shows the token; give it to the person. They then make more tokens for their agents and CI with create_token. Their Scrapers go under <name>/ and are private until they share them.",
    parameters: Schema.Struct({
      admin: Schema.optionalKey(Schema.Boolean),
      name: UserName,
    }),
    success: TokenLink,
  }),
  Tool.make("create_token", {
    ...answers,
    description:
      "Make another token for yourself, such as hermes or ci, named <user>/<name>; it acts as you. The answer carries a url, valid for 24 hours and usable once, that shows the token. Admins may pass user to make one for someone else.",
    parameters: Schema.Struct({
      name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/u)),
      user: Schema.optionalKey(UserName),
    }),
    success: TokenLink,
  }),
  Tool.make("revoke_token", {
    ...answers,
    description:
      "Revoke one of your tokens by name, such as hermes; it stops working within seconds. Admins may pass user to revoke someone else's.",
    parameters: Schema.Struct({
      name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/u)),
      user: Schema.optionalKey(UserName),
    }),
    success: Schema.Struct({ revoked: Schema.String }),
  }).annotate(Tool.Destructive, true),
  Tool.make("deployment_history", {
    ...answers,
    description:
      "Read the retained deployments, newest first: platforms, the platform digests, and releases, from each Scraper id to the Releases a later deploy replaced, with revision, digest, deployedAt, deploymentId and deployedBy. The installed Release is not among them; list_deployments shows it. These are the targets rollback_scraper chooses from.",
    success: DeploymentHistory,
  }).annotate(Tool.Readonly, true)
);

const instructions =
  "Builds, deploys, removes and rolls back Scrapers on this private instance from their TypeScript source. Read get_authoring_guide before writing a Scraper. check_scraper typechecks and bundles, and deploy_build deploys a passed build by its buildId; deploy_scraper does both in one call. Builds answer a buildId to poll with get_build while the status is running; get_build_log shows a build's steps, compiler and bundler output, and list_builds lists recent builds. remove_scraper and rollback_scraper change the installed Releases; list_deployments, get_deployment and deployment_history read them, list_connections reads the provider connections a Release can use; create_connection answers a link where the person enters a provider key, get_connection_request tells when they did, and remove_connection removes one. deploy_build, deploy_scraper, remove_scraper and rollback_scraper change production. Each person has their own user and tokens: Scraper IDs are <owner>/<name>, a new Scraper is private to its owner, and share_scraper shares it with the instance as run or edit; scwrap/ Scrapers belong to the instance. fork_scraper copies a Scraper you may run into your own prefix as a private Scraper to change for yourself. list_users shows who you are, create_token and revoke_token manage your tokens, and add_user (admins) adds a person.";

export interface McpRoute extends BuildRoute {
  readonly release: (request: Request) => Promise<Response>;
}

const releaseRequestId = 1;

const RpcAnswer = <S extends Schema.Top & { readonly DecodingServices: never }>(
  result: S
) =>
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ id: Schema.Literal(releaseRequestId), result }),
      Schema.Struct({
        error: Schema.Struct({ code: Schema.Int, message: Schema.String }),
        id: Schema.Literal(releaseRequestId),
      }),
    ])
  );

const ListedRunTools = RpcAnswer(
  Schema.Struct({ tools: Schema.Array(McpSchema.Tool) })
);

const CalledRunTool = RpcAnswer(McpSchema.CallToolResult);

const notCallersTool = () => new Cause.NoSuchElementError();

const refusedCall = (error: {
  readonly code: number;
  readonly message: string;
}) =>
  error.code === McpSchema.INVALID_PARAMS_ERROR_CODE
    ? new McpSchema.InvalidParams({ message: error.message })
    : notCallersTool();

const releaseFailed = () =>
  new McpSchema.InternalError({ message: "The release Worker did not answer" });

const releaseMessages = (response: Response) => {
  const { body } = response;
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0];

  if (
    body !== null &&
    mediaType?.trim().toLowerCase() === "text/event-stream"
  ) {
    return Stream.fromReadableStream({
      evaluate: () => body,
      onError: releaseFailed,
    }).pipe(
      Stream.decodeText(),
      Stream.pipeThroughChannel(Sse.decode()),
      Stream.map((event) => event.data),
      Stream.mapError(releaseFailed)
    );
  }

  return Stream.fromEffect(
    Effect.tryPromise({
      catch: releaseFailed,
      try: response.text.bind(response),
    })
  );
};

const runTools = (route: McpRoute, request: Request) => {
  const version = McpProtocol.v2026_07_28.protocolVersion;

  const ask = <S extends Schema.Top & { readonly DecodingServices: never }>(
    answer: S,
    method: "tools/call" | "tools/list",
    params: { readonly arguments?: unknown; readonly name?: string }
  ) => {
    const headers = new Headers({
      accept: "application/json, text/event-stream",
      authorization: request.headers.get("authorization") ?? "",
      "content-type": "application/json",
      "mcp-method": method,
      "mcp-protocol-version": version,
    });

    if (params.name !== undefined) {
      headers.set("mcp-name", params.name);
    }

    return Effect.tryPromise({
      catch: releaseFailed,
      // oxlint-disable-next-line typescript/promise-function-async -- the release Worker is a service binding, a Promise boundary.
      try: () =>
        route.release(
          new Request(new URL("/mcp", request.url), {
            body: JSON.stringify({
              id: releaseRequestId,
              jsonrpc: "2.0",
              method,
              params: {
                ...params,
                _meta: {
                  "io.modelcontextprotocol/clientCapabilities": {},
                  "io.modelcontextprotocol/clientInfo": {
                    name: "scwrap-controller",
                    version: "1",
                  },
                  "io.modelcontextprotocol/protocolVersion": version,
                },
              },
            }),
            headers,
            method: "POST",
          })
        ),
    }).pipe(
      Effect.filterOrFail(
        (response) => response.status === 200,
        (response) =>
          response.status === 401 ? notCallersTool() : releaseFailed()
      ),
      Effect.flatMap((response) =>
        releaseMessages(response).pipe(
          Stream.filterMap(Schema.decodeUnknownResult(answer)),
          Stream.runHead,
          Effect.flatMap((message) => Effect.fromOption(message, releaseFailed))
        )
      )
    );
  };

  return McpServer.toolSource({
    call: (name, args) =>
      ask(CalledRunTool, "tools/call", { arguments: args, name }).pipe(
        Effect.flatMap((answered) =>
          "result" in answered
            ? Effect.succeed(answered.result)
            : Effect.fail(refusedCall(answered.error))
        )
      ),
    list: ask(ListedRunTools, "tools/list", {}).pipe(
      Effect.map((answered) =>
        "result" in answered ? answered.result.tools : []
      ),
      Effect.orElseSucceed(() => [])
    ),
  });
};

const forwardToRelease = (route: McpRoute, request: Request) =>
  Effect.tryPromise({
    catch: () =>
      new McpFailure({
        code: "unavailable",
        reason: "The release Worker did not answer",
        status: 503,
      }),
    // oxlint-disable-next-line typescript/promise-function-async -- the release Worker is a service binding, a Promise boundary.
    try: () =>
      route.release(new Request(new URL("/mcp", request.url), request)),
  });

interface Refusal {
  readonly code: string;
  readonly error: string;
  readonly reason?: string;
  readonly status: number;
}

const unexpectedBody = () =>
  new McpFailure({
    code: "instance_failure",
    reason: "The instance answered an unexpected body",
    status: 502,
  });

const answeredFailure = (response: HttpClientResponse.HttpClientResponse) =>
  response.json.pipe(
    Effect.mapError(
      () =>
        new McpFailure({
          code: "instance_failure",
          reason: "The instance answered unreadable JSON",
          status: 502,
        })
    ),
    Effect.flatMap((json) =>
      Effect.fail(
        Schema.decodeUnknownOption(ErrorBody)(json).pipe(
          Option.match({
            onNone: () =>
              new McpFailure({
                code: "instance_failure",
                reason: JSON.stringify(json).slice(0, 4000),
                status: response.status,
              }),
            onSome: ({ code, error }) =>
              new McpFailure({ code, reason: error, status: response.status }),
          })
        )
      )
    )
  );

const refused = (
  failure: Refusal | HttpClientError.HttpClientError | Schema.SchemaError
): Effect.Effect<never, McpFailure> => {
  if (HttpClientError.isHttpClientError(failure)) {
    const { reason, response } = failure;

    if (
      Predicate.isTagged(reason, "TransportError") &&
      Schema.is(McpFailure)(reason.cause)
    ) {
      return Effect.fail(reason.cause);
    }

    return response === undefined ||
      (response.status >= 200 && response.status < 300)
      ? Effect.fail(unexpectedBody())
      : answeredFailure(response);
  }

  return "_tag" in failure
    ? Effect.fail(unexpectedBody())
    : Effect.fail(
        new McpFailure({
          code: failure.code,
          reason: failure.error,
          status: failure.status,
        })
      );
};

const withoutSubmittedDeclaration = <
  Submitted extends { readonly files: Readonly<Record<string, string>> },
>({
  files,
  ...rest
}: Submitted) => ({
  ...rest,
  files: Object.fromEntries(
    Object.entries(files).filter(([name]) => name !== connectionsFile)
  ),
});

const askController = (
  route: McpRoute,
  forwarded: Request
): Effect.Effect<Response, McpFailure> =>
  Effect.tryPromise({
    catch: () =>
      new McpFailure({
        code: "unavailable",
        reason: "The deployment controller did not answer",
        status: 503,
      }),
    // oxlint-disable-next-line typescript/promise-function-async -- the controller is a Durable Object stub, a Promise boundary.
    try: () => route.controller(forwarded),
  });

export const serveControllerMcp = Effect.fn("Instance.controllerMcp")(
  function* serveControllerMcp(
    route: McpRoute,
    request: Request
  ): Effect.fn.Return<Response, Error> {
    const token = yield* authorizedToken(request, route.deployers);

    if (Option.isNone(token)) {
      return yield* forwardToRelease(route, request);
    }

    const authorization = request.headers.get("authorization") ?? "";

    const inProcess = (
      answer: (forwarded: Request) => Effect.Effect<Response, McpFailure>
    ) =>
      HttpClient.make((sent) =>
        HttpClientRequest.toWeb(sent).pipe(
          Effect.map((forwarded) => {
            forwarded.headers.set("authorization", authorization);

            return forwarded;
          }),
          Effect.flatMap(answer),
          Effect.map((answered) => HttpClientResponse.fromWeb(sent, answered)),
          Effect.mapError(
            (cause) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  cause,
                  request: sent,
                }),
              })
          )
        )
      );

    const baseUrl = new URL(request.url).origin;

    const instance = Effect.all({
      builds: HttpApiClient.makeWith(BuildsApi, {
        baseUrl,
        httpClient: inProcess((forwarded) =>
          serveBuildRequest(route, forwarded)
        ),
      }),
      controller: HttpApiClient.makeWith(ControllerApi, {
        baseUrl,
        httpClient: inProcess((forwarded) => askController(route, forwarded)),
      }),
    });

    const send = <A>(
      call: (
        api: Effect.Success<typeof instance>
      ) => Effect.Effect<
        A,
        Refusal | HttpClientError.HttpClientError | Schema.SchemaError
      >
    ) =>
      instance.pipe(
        Effect.flatMap(call),
        Effect.matchEffect({ onFailure: refused, onSuccess: Effect.succeed })
      );

    const generation = send((api) =>
      api.controller.deployments.list({ query: {} })
    ).pipe(Effect.map((state) => state.generation));

    const deploy = (
      payload: Parameters<
        Effect.Success<typeof instance>["controller"]["deployments"]["deploy"]
      >[0]["payload"]
    ) => send((api) => api.controller.deployments.deploy({ payload }));

    const submit = Effect.fn("Instance.controllerMcp.submit")(function* submit(
      verb: "remove" | "rollback",
      input: {
        readonly deploymentId?: string;
        readonly force?: boolean;
        readonly revision?: string;
        readonly scraperId: string;
      }
    ) {
      const expectedGeneration = yield* generation;

      const journaledId =
        input.deploymentId ??
        `${verb}-${input.scraperId.replace("/", "_").slice(0, 60)}-${(expectedGeneration ?? "initial").slice(0, 16)}`;

      const removal: Types.Mutable<typeof RemovalCommand.Type> = {
        deploymentId: journaledId,
        expectedGeneration,
        remove: input.scraperId,
      };

      const rollback: Types.Mutable<typeof RollbackCommand.Type> = {
        deploymentId: journaledId,
        expectedGeneration,
        rollback: input.scraperId,
      };

      if (input.revision !== undefined) {
        rollback.revision = input.revision;
      }

      if (input.force === true) {
        removal.force = true;
        rollback.force = true;
      }

      return yield* send((api) =>
        api.controller.deployments.get({
          params: { deploymentId: journaledId },
        })
      ).pipe(
        Effect.catchIf(
          (failure) => failure.status === 404,
          () => deploy(verb === "remove" ? removal : rollback)
        )
      );
    });

    const handlers = tools.toLayer({
      add_user: (payload) =>
        send((api) => api.controller.accounts.addUser({ payload })),
      check_scraper: (submitted) =>
        send((api) =>
          api.builds.builds.submit({
            payload: withoutSubmittedDeclaration(submitted),
          })
        ),
      create_connection: (payload) =>
        send((api) => api.controller.connections.request({ payload })),
      create_token: (payload) =>
        send((api) => api.controller.accounts.createToken({ payload })),
      deploy_batch: (payload) =>
        send((api) => api.builds.builds.batch({ payload })),
      deploy_build: ({ buildId: id, force, owner: chosen }) => {
        const target: Types.Mutable<
          Parameters<
            Effect.Success<typeof instance>["builds"]["builds"]["deploy"]
          >[0]["payload"]
        > = {};

        if (force === true) {
          target.force = true;
        }

        if (chosen !== undefined) {
          target.owner = chosen;
        }

        return send((api) =>
          api.builds.builds.deploy({ params: { buildId: id }, payload: target })
        );
      },
      deploy_scraper: ({ force, ...submitted }) => {
        const payload: Types.Mutable<typeof BuildRequest.Type> = {
          deploy: true,
          ...withoutSubmittedDeclaration(submitted),
        };

        if (force === true) {
          payload.force = true;
        }

        return send((api) => api.builds.builds.submit({ payload }));
      },
      deployment_history: () =>
        send((api) => api.controller.deployments.history()),
      fork_scraper: ({ deploymentId: chosen, scraperId: id }) =>
        Effect.gen(function* fork() {
          const expectedGeneration = yield* generation;

          return yield* deploy({
            deploymentId:
              chosen ??
              `fork-${id.replace("/", "_").slice(0, 60)}-${(expectedGeneration ?? "initial").slice(0, 16)}`,
            expectedGeneration,
            fork: id,
          });
        }),
      get_authoring_guide: () => Effect.succeed(scraperGuide),
      get_build: ({ buildId: id }) =>
        send((api) => api.builds.builds.get({ params: { buildId: id } })),
      get_build_log: ({ buildId: id }) =>
        send((api) => api.builds.builds.log({ params: { buildId: id } })),
      get_connection_request: ({ requestId }) =>
        send((api) =>
          api.controller.connections.getRequest({ params: { requestId } })
        ),
      get_deployment: ({ deploymentId: id }) =>
        send((api) =>
          api.controller.deployments.get({ params: { deploymentId: id } })
        ),
      list_builds: ({ limit }) =>
        send((api) =>
          api.builds.builds.list({ query: { limit: limit ?? 20 } })
        ),
      list_connections: () => send((api) => api.controller.connections.list()),
      list_deployments: () =>
        send((api) =>
          api.controller.deployments.list({
            query: { include: "deployed,runs" },
          })
        ),
      list_users: () => send((api) => api.controller.accounts.listUsers()),
      remove_connection: ({ name, owner, provider }) =>
        send((api) =>
          api.controller.connections.disconnect({
            params: { name, provider },
            query: owner === undefined ? {} : { owner },
          })
        ),
      remove_scraper: (input) => submit("remove", input),
      revoke_token: ({ name, user }) =>
        send((api) =>
          api.controller.accounts.revokeToken({
            params: { name, user: user ?? token.value.user },
          })
        ),
      rollback_scraper: (input) => submit("rollback", input),
      share_scraper: ({ deploymentId: chosen, scraperId: id, sharing }) =>
        Effect.gen(function* share() {
          const expectedGeneration = yield* generation;

          return yield* deploy({
            deploymentId:
              chosen ??
              `share-${id.replace("/", "_").slice(0, 60)}-${sharing}-${(expectedGeneration ?? "initial").slice(0, 16)}`,
            expectedGeneration,
            share: id,
            sharing,
          });
        }),
    });

    return yield* serveMcp(
      request,
      {
        instructions: `${instructions} ${runInstructions}`,
        path: "/mcp",
      },
      Layer.mergeAll(
        McpServer.toolkit(tools).pipe(Layer.provide(handlers)),
        runTools(route, request)
      )
    );
  }
);
