import {
  connectionKey,
  connectionKeyCheck,
  ControllerApi,
  Incompatibility,
  sharedModule,
} from "@scwrap/deploy/protocol";
import type { ConnectionLink, PlatformRelease } from "@scwrap/deploy/protocol";
import type { Redacted } from "effect";
import {
  ByteSize,
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Schedule,
  Schema,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
  HttpServerError,
  HttpServerRequest,
} from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import {
  deployerCheckedBeforeRouting,
  deployerFailure,
  frontDoor,
  passThrough,
  serveApi,
  serveRoutes,
} from "./api-host.js";
import { authorizedToken, isAdmin } from "./bearer.js";
import type { AccessToken } from "./bearer.js";
import type { BuildRoute, SandboxIdentity } from "./build-route.js";
import { deploymentCloud } from "./deployment-cloud.js";
import type { DeploymentTarget } from "./deployment-cloud.js";
import {
  DeploymentError,
  deploymentDigest,
  describeIncompatibilities,
  normalizePlatform,
} from "./deployment-service.js";
import type { DeploymentService } from "./deployment-service.js";
import { statusErrorResponse, unauthorized } from "./error-body.js";
import { actionDeploy, checkUpdate, install } from "./installations.js";

const Status = Schema.Struct({
  generation: Schema.NullOr(Schema.String),
  pendingDeploymentId: Schema.NullOr(Schema.String),
  platformDigest: Schema.NullOr(Schema.String),
});

const statusOf = (intent: {
  readonly deploymentId: string;
  readonly phase: string;
  readonly manifest: {
    readonly generation: string | null;
    readonly versionId: string | null;
  };
}) => {
  const status = {
    deploymentId: intent.deploymentId,
    generation: intent.manifest.generation,
    status:
      intent.phase === "active" ? ("active" as const) : ("pending" as const),
  };

  return intent.manifest.versionId === null
    ? status
    : { ...status, versionId: intent.manifest.versionId };
};

const ControllerCall = Context.Service<{
  readonly identify: BuildRoute["identify"] | undefined;
  readonly request: Request;
  readonly service: DeploymentService;
  readonly token: AccessToken;
}>("@scwrap/platform-cloudflare/ControllerCall");

const refused = (status: number, message: string) =>
  Effect.fail(new DeploymentError({ message, status }));

const notFoundHere = () => refused(404, "Not found");

const outOfScope = () => refused(403, "This token may not change this");

const tooLarge = () => refused(413, "Request body too large");

const adminOnly = ControllerCall.pipe(
  Effect.flatMap(({ token }) => (isAdmin(token) ? Effect.void : outOfScope()))
);

const withinScope = (
  token: AccessToken,
  command: Readonly<Record<string, Schema.Json>>
) => isAdmin(token) || command.force !== true;

const callerOf = (token: AccessToken) => ({
  admin: token.admin,
  name: token.name,
  user: token.user,
});

const platformCheckPath = "/platform-deployments/check";

export const callerHeader = "scwrap-caller";

const uploadedFromOutside = (
  request: Request,
  command: Readonly<Record<string, Schema.Json>>
) =>
  (Object.hasOwn(command, "artifact") || Object.hasOwn(command, "artifacts")) &&
  request.headers.get(callerHeader) === "external";

const readBody = Effect.fn("readBody")(function* readBody(request: Request) {
  if (request.body === null) {
    return yield* refused(400, "Missing request body");
  }

  const incoming = yield* HttpServerRequest.HttpServerRequest;

  return yield* incoming.text.pipe(
    Effect.provideService(
      HttpServerRequest.MaxBodySize,
      ByteSize.mebibytes(32)
    ),
    Effect.catch(({ reason }) =>
      Predicate.isTagged(reason, "RequestParseError") &&
      reason.reason === "BodyTooLarge"
        ? tooLarge()
        : refused(400, "Unreadable deployment body")
    )
  );
});

const readText = Effect.fn("readText")(function* readText(
  request: Request,
  unreadable: string
) {
  const text = yield* Effect.tryPromise({
    catch: () => new DeploymentError({ message: unreadable, status: 400 }),
    try: request.text.bind(request),
  });

  return text.length > 64 * 1024 ? yield* tooLarge() : text;
});

const catalog = Effect.fn("catalog")(function* catalog(
  include: string | undefined
) {
  const { service } = yield* ControllerCall;
  const included = new Set(include?.split(","));

  const installed = yield* service.catalog({
    deployed: included.has("deployed"),
    isolation: included.has("isolation"),
  });

  if (!included.has("runs")) {
    return installed;
  }

  return { ...installed, activeRuns: yield* service.activeRuns };
});

const history = Effect.fn("history")(function* history() {
  const { service } = yield* ControllerCall;

  return yield* service.history;
});

const deploymentStatus = Effect.fn("deploymentStatus")(
  function* deploymentStatus(deploymentId: string) {
    const { service } = yield* ControllerCall;

    if (!/^[a-zA-Z0-9_-]{1,100}$/u.test(deploymentId)) {
      return yield* notFoundHere();
    }

    const intent = yield* service.status(deploymentId);

    return intent === undefined ? yield* notFoundHere() : statusOf(intent);
  }
);

const deployCommand = Effect.fn("deployCommand")(function* deployCommand(
  path: "/deployments" | "/platform-deployments"
) {
  const { request, service, token } = yield* ControllerCall;

  if (path !== "/deployments") {
    yield* adminOnly;
  }

  const body = yield* readBody(request);

  const command = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
  )(body).pipe(
    Effect.mapError(
      () =>
        new DeploymentError({
          message: "Invalid deployment command",
          status: 400,
        })
    )
  );

  const fields =
    path === "/platform-deployments"
      ? ["users", "platform", "rollbackPlatform"]
      : ["artifact", "artifacts", "remove", "rollback"];

  if (!fields.some((field) => Object.hasOwn(command, field))) {
    return yield* refused(400, `This command is not accepted at ${path}`);
  }

  if (uploadedFromOutside(request, command)) {
    return yield* refused(
      400,
      "The instance installs only what it built: send the source to POST /builds with deploy: true"
    );
  }

  if (!withinScope(token, command)) {
    return yield* outOfScope();
  }

  return statusOf(yield* service.deploy(body, callerOf(token)));
});

const checkPlatform = Effect.fn("checkPlatform")(function* checkPlatform() {
  const { request, service } = yield* ControllerCall;

  yield* adminOnly;

  return { incompatible: yield* service.check(yield* readBody(request)) };
});

const access = Effect.fn("access")(function* access() {
  const { service } = yield* ControllerCall;

  yield* adminOnly;

  return yield* service.users;
});

const tokenLink = (
  request: Request,
  issued: {
    readonly expiresAt: number;
    readonly name: string;
    readonly requestId: string;
  }
) => ({
  expiresAt: issued.expiresAt,
  token: issued.name,
  url: new URL(`/t/${issued.requestId}`, request.url).href,
});

const listUsers = Effect.fn("listUsers")(function* listUsers() {
  const { service, token } = yield* ControllerCall;
  const users = yield* service.users;

  return {
    token: token.name,
    user: token.user,
    users: Object.entries(users)
      .filter(([name]) => token.admin || name === token.user)
      .map(([name, { admin, tokens }]) => ({
        admin: admin === true,
        name,
        tokens: Object.keys(tokens).toSorted(),
      })),
  };
});

const addUser = Effect.fn("addUser")(function* addUser(
  name: string,
  admin: boolean | undefined
) {
  const { request, service, token } = yield* ControllerCall;

  return tokenLink(
    request,
    yield* service.issueToken(callerOf(token), name, "default", {
      admin: admin === true,
      create: true,
    })
  );
});

const createToken = Effect.fn("createToken")(function* createToken(
  name: string,
  user: string | undefined
) {
  const { request, service, token } = yield* ControllerCall;

  return tokenLink(
    request,
    yield* service.issueToken(callerOf(token), user ?? token.user, name)
  );
});

const revokeToken = Effect.fn("revokeToken")(function* revokeToken(
  user: string,
  label: string
) {
  const { service, token } = yield* ControllerCall;

  if (!/^[a-z0-9-]{1,39}$/u.test(user) || !/^[a-z0-9-]{1,64}$/u.test(label)) {
    return yield* notFoundHere();
  }

  return yield* service.revokeToken(callerOf(token), user, label);
});

const rotateSecret = Effect.fn("rotateSecret")(function* rotateSecret(
  name: string,
  rotated: boolean
) {
  const { request, service } = yield* ControllerCall;

  yield* adminOnly;

  if (!/^[A-Z][A-Z0-9_]{0,63}$/u.test(name)) {
    return yield* notFoundHere();
  }

  return yield* service.rotate(
    name,
    rotated ? yield* readText(request, "Unreadable secret") : null
  );
});

const connectionCaller = (token: AccessToken) => ({
  admin: isAdmin(token),
  name: token.user,
});

const connectionLink = (
  request: Request,
  view: Omit<typeof ConnectionLink.Type, "requestId" | "url">,
  requestId: string
) => ({
  requestId,
  url:
    view.status === "pending"
      ? new URL(`/connect/${requestId}`, request.url).href
      : null,
  ...view,
});

const listConnections = Effect.fn("listConnections")(
  function* listConnections() {
    const { service, token } = yield* ControllerCall;
    const connections = yield* service.connections;

    return {
      connections: connections.map((connection) => ({
        ...connection,
        shared: true,
      })),
      token: token.name,
      user: token.user,
    };
  }
);

const connect = Effect.fn("connect")(function* connect() {
  const { request, service, token } = yield* ControllerCall;

  return yield* service.connect(
    connectionCaller(token),
    yield* readText(request, "Unreadable connection")
  );
});

const requestConnection = Effect.fn("requestConnection")(
  function* requestConnection() {
    const { request, service, token } = yield* ControllerCall;

    const { requestId, ...view } = yield* service.requestConnection(
      connectionCaller(token),
      yield* readText(request, "Unreadable connection")
    );

    return connectionLink(request, view, requestId);
  }
);

const readConnectionRequest = Effect.fn("readConnectionRequest")(
  function* readConnectionRequest(requestId: string) {
    const { request, service, token } = yield* ControllerCall;

    if (!/^[\w-]{43}$/u.test(requestId)) {
      return yield* notFoundHere();
    }

    return connectionLink(
      request,
      yield* service.connectionLink(requestId, connectionCaller(token)),
      requestId
    );
  }
);

const disconnect = Effect.fn("disconnect")(function* disconnect(
  provider: string,
  name: string
) {
  const { service } = yield* ControllerCall;

  if (
    !/^[a-z-]{1,32}$/u.test(provider) ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(name)
  ) {
    return yield* notFoundHere();
  }

  return yield* service.disconnect(provider, name);
});

const answered = <A, R>(effect: Effect.Effect<A, DeploymentError, R>) =>
  effect.pipe(Effect.catchTag("DeploymentError", deployerFailure));

const DeploymentHandlers = HttpApiBuilder.group(
  ControllerApi,
  "deployments",
  (handlers) =>
    handlers
      .handle("addSource", ({ payload }) =>
        answered(
          Effect.gen(function* addSource() {
            yield* adminOnly;
            const { service, request } = yield* ControllerCall;
            const added = yield* service.sources.add(payload);

            return added.link === undefined
              ? added
              : {
                  ...added,
                  link: new URL(`/sources/connect/${added.link}`, request.url)
                    .href,
                };
          })
        )
      )
      .handle("reconnectSource", ({ params }) =>
        answered(
          Effect.gen(function* reconnectSource() {
            yield* adminOnly;
            const { service, request } = yield* ControllerCall;

            const { expiresAt, link } = yield* service.sources.reconnect(
              params.name
            );

            return {
              expiresAt,
              link: new URL(`/sources/connect/${link}`, request.url).href,
            };
          })
        )
      )
      .handle("setUpdateToken", ({ payload }) =>
        answered(
          Effect.gen(function* setUpdateToken() {
            yield* adminOnly;
            const { service } = yield* ControllerCall;

            return yield* service.sources.setUpdateToken(payload.token);
          })
        )
      )
      .handle("checkUpdate", ({ params }) =>
        answered(
          Effect.gen(function* update() {
            yield* adminOnly;
            const { service } = yield* ControllerCall;

            return yield* checkUpdate(service, params.name);
          })
        )
      )
      .handleRaw("install", () =>
        answered(
          Effect.gen(function* installPackage() {
            yield* adminOnly;
            const call = yield* ControllerCall;

            return statusOf(
              yield* install(
                call,
                yield* readBody(call.request),
                callerOf(call.token)
              )
            );
          })
        )
      )
      .handle("list", ({ query }) => answered(catalog(query.include)))
      .handle("history", () => answered(history()))
      .handle("get", ({ params }) =>
        answered(deploymentStatus(params.deploymentId))
      )
      .handleRaw("deploy", () => answered(deployCommand("/deployments")))
      .handleRaw("deployPlatform", () =>
        answered(deployCommand("/platform-deployments"))
      )
      .handleRaw("checkPlatform", () => answered(checkPlatform()))
      .handle("access", () => answered(access()))
);

const AccountHandlers = HttpApiBuilder.group(
  ControllerApi,
  "accounts",
  (handlers) =>
    handlers
      .handle("listUsers", () => answered(listUsers()))
      .handle("addUser", ({ payload }) =>
        answered(addUser(payload.name, payload.admin))
      )
      .handle("createToken", ({ payload }) =>
        answered(createToken(payload.name, payload.user))
      )
      .handle("revokeToken", ({ params }) =>
        answered(revokeToken(params.user, params.name))
      )
      .handleRaw("rotateSecret", ({ params }) =>
        answered(rotateSecret(params.name, true))
      )
      .handle("deleteSecret", ({ params }) =>
        answered(rotateSecret(params.name, false))
      )
);

const ConnectionHandlers = HttpApiBuilder.group(
  ControllerApi,
  "connections",
  (handlers) =>
    handlers
      .handle("list", () => answered(listConnections()))
      .handleRaw("connect", () => answered(connect()))
      .handleRaw("request", () => answered(requestConnection()))
      .handle("getRequest", ({ params }) =>
        answered(readConnectionRequest(params.requestId))
      )
      .handle("disconnect", ({ params }) =>
        answered(disconnect(params.provider, params.name))
      )
);

const controllerApp = Effect.runSync(
  Effect.scoped(
    HttpRouter.toHttpEffect(
      HttpApiBuilder.layer(ControllerApi).pipe(
        Layer.provide(
          Layer.mergeAll(
            DeploymentHandlers,
            AccountHandlers,
            ConnectionHandlers
          ).pipe(Layer.provide(deployerCheckedBeforeRouting))
        ),
        Layer.provide(HttpServer.layerServices)
      )
    )
  )
);

const escapeHtml = (text: string) =>
  text.replaceAll(/[&<>"']/gu, (character) => `&#${character.codePointAt(0)};`);

const formPage = (status: number, body: string) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect a provider</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}input{font:inherit;width:100%;box-sizing:border-box;padding:.5rem;margin:.25rem 0 1rem}button{font:inherit;padding:.5rem 1rem}dt{font-weight:600}dd{margin:0 0 .5rem}</style></head><body>${body}</body></html>`,
    {
      headers: {
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
      status,
    }
  );

const tokenPageFor = Effect.fn("serveTokenLink")(function* tokenPageFor<R>(
  service: DeploymentService<R>,
  request: Request,
  requestId: string
): Effect.fn.Return<Response, never, R> {
  return yield* service.revealToken(requestId).pipe(
    Effect.map(({ name, token }) =>
      formPage(
        200,
        `<h1>${escapeHtml(name)}</h1><p>Copy this token now; the instance keeps only its digest and will not show it again. Use it as SCWRAP_INSTANCE_TOKEN, or as the bearer for ${escapeHtml(new URL("/mcp", request.url).href)}.</p><input readonly value="${escapeHtml(token)}">`
      )
    ),
    Effect.catchTag("DeploymentError", ({ message, status }) =>
      Effect.succeed(
        formPage(
          status,
          `<h1>This link does not work</h1><p>${escapeHtml(message)}</p>`
        )
      )
    )
  );
});

export type KeyProbe = (check: {
  readonly headers: Readonly<Record<string, string>>;
  readonly url: string;
}) => Effect.Effect<number>;

const fetchProbe: KeyProbe = (check) =>
  HttpClient.get(check.url, { headers: check.headers }).pipe(
    Effect.map((response) => response.status),
    Effect.scoped,
    Effect.provide(FetchHttpClient.layer),
    Effect.orElseSucceed(() => 0)
  );

const connectForm = Effect.fn("serveConnectForm")(function* connectForm<R>(
  service: DeploymentService<R>,
  request: Request,
  requestId: string,
  probe: KeyProbe,
  submitted: boolean
): Effect.fn.Return<Response, never, R> {
  const answer = yield* Effect.gen(function* answer() {
    const link = yield* service.connectionLink(requestId, null);

    const describe = (view: typeof link) =>
      `<dl><dt>Provider</dt><dd>${escapeHtml(view.provider)}</dd><dt>Name</dt><dd>${escapeHtml(view.name ?? "default, or the first free default-2, default-3, …")}</dd><dt>Requested by</dt><dd>${escapeHtml(view.owner)}; every Scraper on the instance can use it</dd>${Object.entries(
        view.settings
      )
        .map(
          ([key, value]) =>
            `<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd>`
        )
        .join("")}</dl>`;

    if (link.status === "connected") {
      return formPage(
        200,
        `<h1>Connected</h1><p>The ${escapeHtml(link.provider)} connection ${escapeHtml(link.connection?.name ?? "")} is stored. You can close this page.</p>`
      );
    }

    if (link.status === "expired") {
      return formPage(
        410,
        "<h1>This link expired</h1><p>Ask the agent for a new one.</p>"
      );
    }

    const form = (notice: string) =>
      formPage(
        notice === "" ? 200 : 400,
        `<h1>Connect ${escapeHtml(link.provider)}</h1>${describe(link)}${notice}<form method="post" autocomplete="off"><label for="key">Enter ${escapeHtml(connectionKey[link.provider] ?? "the key")}</label><input id="key" name="key" type="password" autofocus><button type="submit">Store the key</button></form><p>The key goes to this instance only and is stored as a Worker secret; it is never shown again.</p>`
      );

    if (!submitted) {
      return form("");
    }

    const fields = yield* Effect.tryPromise({
      catch: () =>
        new DeploymentError({ message: "Unreadable form", status: 400 }),
      try: request.text.bind(request),
    });

    const key = (new URLSearchParams(fields).get("key") ?? "").trim();

    const check = connectionKeyCheck(link.provider, {
      ...link.settings,
      key,
    });

    const status = check === null ? null : yield* probe(check);

    if (status === 401 || status === 403) {
      return form(
        `<p><strong>${escapeHtml(link.provider)} refused this key (HTTP ${status}). Nothing was stored.</strong></p>`
      );
    }

    return yield* service.completeConnection(requestId, key).pipe(
      Effect.map((done) =>
        formPage(
          200,
          `<h1>Connected</h1><p>The ${escapeHtml(done.provider)} connection ${escapeHtml(done.connection?.name ?? "")} is stored${status === null || (status >= 200 && status < 300) ? "" : ` without a check by ${escapeHtml(done.provider)}`}. You can close this page and tell the agent.</p>`
        )
      ),
      Effect.catchIf(
        (error) => error.status === 400,
        (error) =>
          Effect.succeed(
            form(`<p><strong>${escapeHtml(error.message)}</strong></p>`)
          )
      )
    );
  }).pipe(
    Effect.catchTag("DeploymentError", ({ message, status }) =>
      Effect.succeed(
        formPage(
          status,
          `<h1>This link does not work</h1><p>${escapeHtml(message)}</p>`
        )
      )
    )
  );

  return answer;
});

export const serveDeploymentRequest = Effect.fn("serveDeploymentRequest")(
  function* serveDeploymentRequest(
    service: DeploymentService,
    request: Request,
    tokens: readonly AccessToken[],
    identify?: (code: string) => Promise<SandboxIdentity>
  ): Effect.fn.Return<Response> {
    if (new URL(request.url).pathname === "/installations/deploy") {
      const body = readBody(request).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(request)
        )
      );

      return yield* actionDeploy({ identify, service }, request, body).pipe(
        Effect.map((answer) =>
          Response.json("phase" in answer ? statusOf(answer) : answer)
        ),
        Effect.catchTag("DeploymentError", ({ message, status }) =>
          Effect.succeed(statusErrorResponse(status, message))
        )
      );
    }

    const authorized = yield* authorizedToken(request, tokens);

    if (Option.isNone(authorized)) {
      return unauthorized();
    }

    return yield* serveApi(controllerApp, request, () =>
      statusErrorResponse(400, "Invalid request")
    ).pipe(
      Effect.catchDefect((defect) =>
        HttpServerError.isHttpServerError(defect) &&
        Predicate.isTagged(defect.reason, "RequestParseError")
          ? Effect.succeed(statusErrorResponse(400, "Unreadable body"))
          : Effect.die(defect)
      ),
      Effect.provideService(ControllerCall, {
        identify,
        request,
        service,
        token: authorized.value,
      })
    );
  }
);

const ControllerObjectCall = Context.Service<{
  readonly api: Effect.Effect<Response>;
  readonly probe: KeyProbe;
  readonly request: Request;
  readonly service: DeploymentService;
}>("@scwrap/platform-cloudflare/ControllerObjectCall");

const LinkId = Schema.Struct({
  requestId: Schema.String.check(Schema.isPattern(/^[\w-]{43}$/u)),
});

const linkPage = (
  page: (
    call: typeof ControllerObjectCall.Service,
    requestId: string
  ) => Effect.Effect<Response>
) =>
  Effect.gen(function* answerLinkPage() {
    const call = yield* ControllerObjectCall;

    const link = yield* HttpRouter.schemaPathParams(LinkId).pipe(Effect.option);

    return passThrough(
      Option.isSome(link)
        ? yield* page(call, link.value.requestId)
        : formPage(404, "<h1>Not found</h1>")
    );
  });

const noPage = Effect.sync(() =>
  passThrough(formPage(404, "<h1>Not found</h1>"))
);

const toApi = ControllerObjectCall.pipe(
  Effect.flatMap(({ api }) => api),
  Effect.map(passThrough)
);

const tokenIntro = linkPage(() =>
  Effect.sync(() =>
    formPage(
      200,
      '<h1>Your Scwrap token</h1><p>The token shows once. Open it only where you can copy it into your agent, CI secret or password manager.</p><form method="post"><button type="submit">Show the token</button></form>'
    )
  )
);

const tokenReveal = linkPage(({ request, service }, requestId) =>
  tokenPageFor(service, request, requestId)
);

const connectPage = (submitted: boolean) =>
  linkPage(({ probe, request, service }, requestId) =>
    connectForm(service, request, requestId, probe, submitted)
  );

const githubForm = linkPage(({ request, service }, requestId) =>
  Effect.gen(function* connectGithub() {
    if (request.method === "GET") {
      const repository = yield* service.sources.pendingRepository(requestId);

      return formPage(
        200,
        `<h1>Connect GitHub</h1><p>Give Scwrap read-only access to releases from <strong>${escapeHtml(repository)}</strong>. Use a fine-grained token with Contents: Read for this repository only.</p><form method="post" autocomplete="off"><label for="key">GitHub read token</label><input id="key" name="key" type="password" required><button type="submit">Connect repository</button></form><p>Scrapers cannot read this token. This link works once.</p>`
      );
    }

    const fields = new URLSearchParams(
      yield* readText(request, "Unreadable form")
    );

    yield* service.sources.connect(requestId, (fields.get("key") ?? "").trim());

    return formPage(
      200,
      "<h1>GitHub connected</h1><p>You can close this page.</p>"
    );
  }).pipe(
    Effect.catchTag("DeploymentError", ({ message, status }) =>
      Effect.succeed(
        formPage(
          status,
          `<h1>Cannot connect GitHub</h1><p>${escapeHtml(message)}</p>`
        )
      )
    )
  )
);

const controllerObjectApp = frontDoor(
  HttpRouter.toHttpEffect(
    Layer.mergeAll(
      HttpRouter.add("GET", "/sources/connect/:requestId", githubForm),
      HttpRouter.add("POST", "/sources/connect/:requestId", githubForm),
      HttpRouter.add("GET", "/connect/:requestId", connectPage(false)),
      HttpRouter.add("POST", "/connect/:requestId", connectPage(true)),
      HttpRouter.add("*", "/connect/*", noPage),
      HttpRouter.add("*", "/connect", toApi),
      HttpRouter.add("GET", "/t/:requestId", tokenIntro),
      HttpRouter.add("POST", "/t/:requestId", tokenReveal),
      HttpRouter.add("*", "/t/*", noPage),
      HttpRouter.add("*", "/t", toApi)
    )
  )
);

export const serveControllerObject = (
  service: DeploymentService,
  request: Request,
  api: Effect.Effect<Response>,
  probe: KeyProbe = fetchProbe
): Effect.Effect<Response> =>
  serveRoutes(controllerObjectApp, request, api).pipe(
    Effect.orDie,
    Effect.provideService(ControllerObjectCall, {
      api,
      probe,
      request,
      service,
    })
  );

export interface ControllerWorkerHost {
  readonly builds: (request: Request) => Promise<Response>;
  readonly controller: (request: Request) => Promise<Response>;
  readonly dashboard: ((request: Request) => Promise<Response>) | undefined;
  readonly mcp: (request: Request) => Promise<Response>;
  readonly release: (request: Request) => Promise<Response>;
}

const ControllerWorkerCall = Context.Service<
  ControllerWorkerHost & { readonly request: Request }
>("@scwrap/platform-cloudflare/ControllerWorkerCall");

const answeredBy = (
  pick: (
    host: ControllerWorkerHost
  ) => ((request: Request) => Promise<Response>) | undefined
) =>
  ControllerWorkerCall.pipe(
    Effect.flatMap((call) =>
      Effect.promise(
        // oxlint-disable-next-line typescript/promise-function-async -- the controller Worker answers through Promise-based bindings.
        () => (pick(call) ?? call.release)(call.request)
      )
    )
  );

const forwardedTo = (
  pick: (
    host: ControllerWorkerHost
  ) => ((request: Request) => Promise<Response>) | undefined
) => answeredBy(pick).pipe(Effect.map(passThrough));

const dashboardRoot = ControllerWorkerCall.pipe(
  Effect.flatMap(({ dashboard, request }) =>
    dashboard === undefined
      ? forwardedTo((host) => host.release)
      : Effect.succeed(
          passThrough(
            Response.redirect(new URL("/dashboard/", request.url).href, 308)
          )
        )
  )
);

const controllerPaths = [
  "/connect",
  "/connections",
  "/deployments",
  "/installations",
  "/platform-deployments",
  "/secrets",
  "/sources",
  "/t",
  "/tokens",
  "/users",
] as const;

const controllerWorkerApp = frontDoor(
  HttpRouter.toHttpEffect(
    Layer.mergeAll(
      HttpRouter.add(
        "*",
        "/builds/*",
        forwardedTo((host) => host.builds)
      ),
      HttpRouter.add(
        "*",
        "/mcp",
        forwardedTo((host) => host.mcp)
      ),
      HttpRouter.add("*", "/dashboard", dashboardRoot),
      HttpRouter.add(
        "*",
        "/dashboard/*",
        forwardedTo((host) => host.dashboard)
      ),
      ...controllerPaths.map((path) =>
        HttpRouter.add(
          "*",
          `${path}/*`,
          forwardedTo((host) => host.controller)
        )
      )
    )
  )
);

export const serveControllerWorker = (
  host: ControllerWorkerHost,
  request: Request
): Effect.Effect<Response> =>
  serveRoutes(
    controllerWorkerApp,
    request,
    answeredBy((call) => call.release)
  ).pipe(
    Effect.orDie,
    Effect.provideService(ControllerWorkerCall, { ...host, request })
  );

export const checkPlatformCompatibility = Effect.fn(
  "checkPlatformCompatibility"
)(function* checkPlatformCompatibility(options: {
  readonly instanceUrl: string;
  readonly adminToken: Redacted.Redacted;
  readonly platform: typeof PlatformRelease.Type;
}) {
  const sdk = options.platform.modules.find(
    (module) => module.name === sharedModule
  );

  if (sdk === undefined) {
    return yield* new DeploymentError({
      message: `The platform has no ${sharedModule}`,
      status: 400,
    });
  }

  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${options.instanceUrl}${platformCheckPath}`).pipe(
      HttpClientRequest.bearerToken(options.adminToken),
      HttpClientRequest.bodyText(sdk.content, "text/javascript")
    )
  ).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.option
  );

  if (Option.isNone(response)) {
    return "no answer";
  }

  if (response.value.status === 401 || response.value.status === 403) {
    return yield* new DeploymentError({
      message: `The compatibility check returned HTTP ${response.value.status}; use the admin token`,
      status: response.value.status,
    });
  }

  if (response.value.status !== 200) {
    return `HTTP ${response.value.status}`;
  }

  const { incompatible } = yield* HttpClientResponse.schemaBodyJson(
    Schema.Struct({ incompatible: Schema.Array(Incompatibility) })
  )(response.value).pipe(
    Effect.mapError(
      () =>
        new DeploymentError({
          message: "Invalid compatibility check response",
          status: 503,
        })
    )
  );

  if (incompatible.length > 0) {
    return yield* new DeploymentError({
      message: `The new platform's ${sharedModule} would break installed Releases, so nothing was changed: ${describeIncompatibilities(incompatible)}. Redeploy them built against the new SDK first, or keep exporting those names.`,
      status: 409,
    });
  }

  return "compatible";
});

export interface BootstrapInstanceOptions extends DeploymentTarget {
  readonly bootstrapSecrets: Readonly<Record<string, Redacted.Redacted>>;
  readonly platform: typeof PlatformRelease.Type;
}

export interface InstallInstanceOptions extends BootstrapInstanceOptions {
  readonly instanceUrl: string;
  readonly adminToken: Redacted.Redacted;
}

const BootstrapClasses = Schema.Struct({
  bindings: Schema.optionalKey(
    Schema.Array(
      Schema.StructWithRest(
        Schema.Struct({
          class_name: Schema.optionalKey(Schema.String),
          type: Schema.String,
        }),
        [Schema.Record(Schema.String, Schema.Json)]
      )
    )
  ),
});

export const bootstrapInstance = Effect.fn("bootstrapInstance")(
  function* bootstrapInstance(options: BootstrapInstanceOptions) {
    const cloud = yield* deploymentCloud(options);

    if (yield* cloud.exists) {
      return false;
    }

    const platform = yield* normalizePlatform(options.platform);

    const { bindings = [] } = yield* Schema.decodeUnknownEffect(
      BootstrapClasses
    )(options.platform.metadata).pipe(Effect.orDie);

    yield* cloud.bootstrap(
      {
        ...options.platform,
        metadata: {
          ...Object.fromEntries(
            Object.entries(options.platform.metadata).filter(
              ([key]) => key !== "containers"
            )
          ),
          bindings: bindings.filter(
            (binding) =>
              binding.type !== "durable_object_namespace" ||
              binding.class_name === "Runner"
          ),
          migrations: { new_sqlite_classes: ["Runner"], new_tag: "v1" },
        },
      },
      [
        ...options.platform.modules,
        {
          content:
            "export const installed={};export const runtimeGeneration=null;",
          name: "installed-releases.mjs",
        },
      ],
      yield* deploymentDigest(JSON.stringify(platform)),
      options.bootstrapSecrets
    );

    yield* cloud.hidePublicUrls;

    return true;
  }
);

export const installInstance = Effect.fn("installInstance")(
  function* installInstance(options: InstallInstanceOptions) {
    const cloud = yield* deploymentCloud(options);
    const http = yield* HttpClient.HttpClient;
    const platform = yield* normalizePlatform(options.platform);

    const platformDigest = yield* deploymentDigest(JSON.stringify(platform));

    if (!(yield* bootstrapInstance(options))) {
      yield* cloud.hidePublicUrls;
    }

    const call = (request: HttpClientRequest.HttpClientRequest) =>
      http
        .execute(
          request.pipe(HttpClientRequest.bearerToken(options.adminToken))
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, {
            redirect: "error",
          }),
          Effect.mapError(
            () =>
              new DeploymentError({
                message:
                  "Instance response lost; resume installation with the same inputs",
                status: 503,
              })
          ),
          Effect.flatMap(
            (response): Effect.Effect<Schema.Json, DeploymentError> =>
              response.status === 200
                ? response.json.pipe(
                    Effect.mapError(
                      () =>
                        new DeploymentError({
                          message: "Invalid instance response",
                          status: 503,
                        })
                    )
                  )
                : response.text.pipe(
                    Effect.orElseSucceed(() => ""),
                    Effect.flatMap((body) =>
                      Effect.fail(
                        new DeploymentError({
                          message: `Instance deployment request returned HTTP ${response.status}${body === "" ? "" : `: ${body.slice(0, 500)}`}`,
                          status: response.status,
                        })
                      )
                    )
                  )
          )
        );

    const readState = call(
      HttpClientRequest.get(`${options.instanceUrl}/deployments`)
    ).pipe(
      Effect.flatMap((body) =>
        Schema.decodeUnknownEffect(Status)(body).pipe(
          Effect.mapError(
            () =>
              new DeploymentError({
                message: "Target is not a readable Scwrap instance",
                status: 409,
              })
          )
        )
      ),
      Effect.retry({
        schedule: Schedule.exponential("250 millis").pipe(
          Schedule.upTo({ times: 8 })
        ),
        while: (error) => error.status === 503,
      })
    );

    let current = yield* readState;

    if (current.pendingDeploymentId !== null) {
      yield* call(
        HttpClientRequest.get(
          `${options.instanceUrl}/deployments/${encodeURIComponent(current.pendingDeploymentId)}`
        )
      );
      current = yield* readState;
    }

    if (current.platformDigest !== platformDigest) {
      const deploymentId = `platform-${yield* deploymentDigest(JSON.stringify([platformDigest, current.generation]))}`;

      yield* call(
        HttpClientRequest.post(
          `${options.instanceUrl}/platform-deployments`
        ).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            deploymentId,
            expectedGeneration: current.generation,
            platform,
          })
        )
      );
    }

    const confirmed = yield* readState;

    if (
      confirmed.platformDigest !== platformDigest ||
      confirmed.pendingDeploymentId !== null
    ) {
      return yield* new DeploymentError({
        message: "Platform activation not yet confirmed",
        status: 503,
      });
    }

    return {
      generation: confirmed.generation,
      platformDigest,
      versionId: yield* cloud.current,
      workerName: options.workerName,
    };
  }
);
