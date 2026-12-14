import { ErrorBody } from "@scwrap/client/protocol";
import {
  ConnectionEntry,
  ConnectionLink,
  ConnectionList,
  ConnectionName,
  ConnectionProvider,
  ControllerApi,
  DeploymentHistory,
  DeploymentState,
  DeploymentStatus,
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
import type { AccessToken } from "./bearer.js";
import { McpFailure, runInstructions, serveMcp } from "./instance-mcp.js";
import { scraperGuide } from "./scraper-guide.js";

const answers = { failure: McpFailure, failureMode: "return" } as const;

const deploymentId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{1,100}$/u)
);

const scraperId = Schema.String.check(
  Schema.isPattern(
    /^(?:[a-z0-9][a-z0-9-]{0,38}\/)?[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u
  )
).annotate({
  description:
    "The Scraper's ID, its plain name such as earthquakes or fff-schedule.",
});

const command = {
  deploymentId: Schema.optionalKey(
    deploymentId.annotate({
      description:
        "Optional. Your own idempotency key for this command, not a deployment to act on: calling again with the same deploymentId returns that deployment instead of submitting the command again. Without it, a repeated call after a lost answer may run the command twice.",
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
      "Read how to write a Scraper, wire its Capabilities and package it in a Collection, with a complete TypeScript example.",
    success: Schema.String,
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
      "Read a deployment by deploymentId: pending or active, the generation it installs and its Worker versionId. Reading reconciles a pending deployment with Cloudflare.",
    parameters: Schema.Struct({ deploymentId }),
    success: DeploymentStatus,
  }).annotate(Tool.Readonly, true),
  Tool.make("list_connections", {
    ...answers,
    description:
      'Read the instance\'s connections, which every Release can use: each provider\'s key the instance holds, with provider, name, owner (the token that stored it), keySet and keySetAt, never the key. keySet true means the connection holds a key; false means it has none, as browser-run never needs one and a self-hosted Firecrawl may not; null means the instance cannot tell. keySetAt is when the key was stored, in milliseconds since the epoch, null if stored before the instance recorded it. A Layer such as browserUse({ connection: "name" }) asks for a name, "default" unless given. create_connection adds or changes one.',
    success: ConnectionList,
  }).annotate(Tool.Readonly, true),
  Tool.make("create_connection", {
    ...answers,
    description:
      "Add a connection or replace an existing name's key and settings. Every Release on the instance can use it. Give the person the single-use url to enter their key or password within 30 minutes, then poll get_connection_request with the requestId until connected or expired. browser-run connects immediately. Never put a key or password in settings. Required settings: url for surfsky (dashboard HTTPS API origin under *.surfsky.io, shared by scrape and browser), username for oxylabs-browser (include the suffix), oxylabs-scraper (Classic API user) or oxylabs-residential (omit customer-), account for workers-ai. Optional settings: url for self-hosted Firecrawl, groups, hostname or port for apify-proxy. scraperapi, oxylabs-web and browser-use need no settings.",
    parameters: Schema.Struct({
      name: Schema.optionalKey(
        ConnectionName.annotate({
          description:
            "The connection's name; without it default, then default-2, default-3 and so on. Naming an existing connection replaces it once the key is entered.",
        })
      ),
      provider: ConnectionProvider,
      settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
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
      "Remove a connection and its key by provider and name. Releases that used it fail their next call that needs it.",
    parameters: Schema.Struct({
      name: ConnectionName,
      provider: ConnectionProvider,
    }),
    success: ConnectionEntry,
  }).annotate(Tool.Destructive, true),
  Tool.make("list_users", {
    ...answers,
    description:
      "Read who you are (user and token) and the instance's users with their token names, never the tokens; a non-admin sees only themselves.",
    success: UserList,
  }).annotate(Tool.Readonly, true),
  Tool.make("add_user", {
    ...answers,
    description:
      "Admin only. Add a person as a user and make their first token, <name>/default. The answer carries a url, valid for 24 hours and usable once, that shows the token; give it to the person. They then make more tokens for their agents and CI with create_token. Every token sees, runs and updates every Scraper on the instance.",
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
  "Read get_authoring_guide before writing a Scraper. Install Collections from bundles. remove_scraper and rollback_scraper change standalone Releases in production. list_deployments, get_deployment and deployment_history read deployment state. list_connections shows provider connections. create_connection returns a link for entering a key, get_connection_request checks its status and remove_connection removes a connection. list_users shows who you are, create_token and revoke_token manage your tokens, and add_user (admins) adds a person.";

export interface McpRoute {
  readonly controller: (request: Request) => Promise<Response>;
  readonly deployers: readonly AccessToken[];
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

    const httpClient = HttpClient.make((sent) =>
      HttpClientRequest.toWeb(sent).pipe(
        Effect.flatMap((forwarded) => {
          forwarded.headers.set("authorization", authorization);

          return askController(route, forwarded);
        }),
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

    const instance = HttpApiClient.makeWith(ControllerApi, {
      baseUrl: new URL(request.url).origin,
      httpClient,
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

    const generation = send((api) => api.deployments.list({ query: {} })).pipe(
      Effect.map((state) => state.generation)
    );

    const deploy = (
      payload: Parameters<
        Effect.Success<typeof instance>["deployments"]["deploy"]
      >[0]["payload"]
    ) => send((api) => api.deployments.deploy({ payload }));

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
        api.deployments.get({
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
      add_user: (payload) => send((api) => api.accounts.addUser({ payload })),
      create_connection: (payload) =>
        send((api) => api.connections.request({ payload })),
      create_token: (payload) =>
        send((api) => api.accounts.createToken({ payload })),
      deployment_history: () => send((api) => api.deployments.history()),
      get_authoring_guide: () => Effect.succeed(scraperGuide),
      get_connection_request: ({ requestId }) =>
        send((api) => api.connections.getRequest({ params: { requestId } })),
      get_deployment: ({ deploymentId: id }) =>
        send((api) => api.deployments.get({ params: { deploymentId: id } })),
      list_connections: () => send((api) => api.connections.list()),
      list_deployments: () =>
        send((api) =>
          api.deployments.list({
            query: { include: "deployed,runs" },
          })
        ),
      list_users: () => send((api) => api.accounts.listUsers()),
      remove_connection: ({ name, provider }) =>
        send((api) =>
          api.connections.disconnect({ params: { name, provider } })
        ),
      remove_scraper: (input) => submit("remove", input),
      revoke_token: ({ name, user }) =>
        send((api) =>
          api.accounts.revokeToken({
            params: { name, user: user ?? token.value.user },
          })
        ),
      rollback_scraper: (input) => submit("rollback", input),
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
