import {
  connectionKey,
  connectionKeyCheck,
  Incompatibility,
  sharedModule,
} from "@scwrap/deploy/protocol";
import type { PlatformRelease } from "@scwrap/deploy/protocol";
import type { Redacted } from "effect";
import { Effect, Option, Schedule, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import { authorizedToken, isAdmin, may } from "./bearer.js";
import type { AccessToken } from "./bearer.js";
import { deploymentCloud } from "./deployment-cloud.js";
import type { DeploymentTarget } from "./deployment-cloud.js";
import {
  DeploymentError,
  deploymentDigest,
  describeIncompatibilities,
  normalizePlatform,
} from "./deployment-service.js";
import type { DeploymentService } from "./deployment-service.js";
import {
  errorResponse,
  notFound,
  statusErrorResponse,
  unauthorized,
} from "./error-body.js";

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
    status: intent.phase === "active" ? "active" : "pending",
  };

  return intent.manifest.versionId === null
    ? status
    : { ...status, versionId: intent.manifest.versionId };
};

const tooLarge = () =>
  errorResponse(413, { code: "too_large", error: "Request body too large" });

const rotateSecret = Effect.fn("rotateSecret")(
  function* rotateSecret<R>(
    service: DeploymentService<R>,
    path: string,
    request: Request
  ) {
    const name = /^\/secrets\/(?<name>[A-Z][A-Z0-9_]{0,63})$/u.exec(path)
      ?.groups?.name;

    if (name === undefined) {
      return notFound();
    }

    if (request.method === "DELETE") {
      return Response.json(yield* service.rotate(name, null));
    }

    if (request.method !== "PUT") {
      return notFound();
    }

    const value = yield* Effect.tryPromise({
      catch: () =>
        new DeploymentError({ message: "Unreadable secret", status: 400 }),
      try: request.text.bind(request),
    });

    if (value.length > 64 * 1024) {
      return tooLarge();
    }

    return Response.json(yield* service.rotate(name, value));
  },
  Effect.match({
    onFailure: (error): Response =>
      statusErrorResponse(error.status, error.message),
    onSuccess: (response): Response => response,
  })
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

const catalogResponse = Effect.fn("catalogResponse")(function* catalogResponse<
  R,
>(service: DeploymentService<R>, request: Request, token: AccessToken) {
  const include = new Set(
    new URL(request.url).searchParams.get("include")?.split(",")
  );

  const catalog = yield* service.catalog({
    deployed: include.has("deployed"),
    isolation: include.has("isolation"),
  });

  const visible = {
    ...catalog,
    releases: catalog.releases.filter(({ id, sharing }) =>
      may(token, "read", id, sharing)
    ),
  };

  if (!include.has("runs")) {
    return Response.json(visible);
  }

  const activeRuns = yield* service.activeRuns;

  return Response.json({
    ...visible,
    activeRuns:
      activeRuns?.filter(({ scraper }) =>
        visible.releases.some(({ id }) => id === scraper)
      ) ?? null,
  });
});

const platformCheckPath = "/platform-deployments/check";

const accessPath = "/platform-deployments/access";

export const callerHeader = "scwrap-caller";

const uploadedFromOutside = (
  request: Request,
  command: Readonly<Record<string, Schema.Json>>
) =>
  Object.hasOwn(command, "artifact") &&
  request.headers.get(callerHeader) === "external";

const outOfScope = () =>
  errorResponse(403, {
    code: "out_of_scope",
    error: "This token may not change this",
  });

const readBody = Effect.fn("readBody")(function* readBody(request: Request) {
  const reader = request.body?.getReader();

  if (reader === undefined) {
    return errorResponse(400, {
      code: "invalid_request",
      error: "Missing request body",
    });
  }

  const chunks: Uint8Array[] = [];
  let size = 0;

  while (true) {
    const next = yield* Effect.tryPromise({
      catch: () =>
        new DeploymentError({
          message: "Unreadable deployment body",
          status: 400,
        }),
      try: reader.read.bind(reader),
    });

    if (next.done) {
      break;
    }

    const chunk = yield* Schema.decodeUnknownEffect(Schema.Uint8Array)(
      next.value
    ).pipe(
      Effect.mapError(
        () =>
          new DeploymentError({
            message: "Invalid deployment bytes",
            status: 400,
          })
      )
    );

    size += chunk.byteLength;

    if (size > 32 * 1024 * 1024) {
      yield* Effect.promise(reader.cancel.bind(reader));

      return tooLarge();
    }

    chunks.push(chunk);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(bytes);
});

const readDeployments = Effect.fn("readDeployments")(function* readDeployments<
  R,
>(
  service: DeploymentService<R>,
  request: Request,
  path: string,
  token: AccessToken
) {
  if (path === "/deployments") {
    return yield* catalogResponse(service, request, token);
  }

  if (path === "/deployments/history") {
    const { platforms, releases } = yield* service.history;
    const { releases: installed } = yield* service.catalog();

    return Response.json({
      platforms,
      releases: Object.fromEntries(
        Object.entries(releases).filter(([id]) =>
          may(
            token,
            "deploy",
            id,
            installed.find((release) => release.id === id)?.sharing
          )
        )
      ),
    });
  }

  if (path === accessPath) {
    if (!isAdmin(token)) {
      return outOfScope();
    }

    return Response.json(yield* service.users);
  }

  const id = /^\/deployments\/(?<id>[a-zA-Z0-9_-]{1,100})$/u.exec(path)?.groups
    ?.id;

  if (id === undefined) {
    return notFound();
  }

  const intent = yield* service.status(id);

  return intent === undefined ? notFound() : Response.json(statusOf(intent));
});

const serveDeploymentRoutes = Effect.fn("serveDeploymentRoutes")(
  function* serveDeploymentRoutes<R>(
    service: DeploymentService<R>,
    request: Request,
    token: AccessToken
  ): Effect.fn.Return<Response, DeploymentError, R> {
    const path = new URL(request.url).pathname;

    if (request.method === "GET") {
      return yield* readDeployments(service, request, path, token);
    }

    if (
      (path !== "/deployments" &&
        path !== "/platform-deployments" &&
        path !== platformCheckPath) ||
      request.method !== "POST"
    ) {
      return notFound();
    }

    if (path !== "/deployments" && !isAdmin(token)) {
      return outOfScope();
    }

    const body = yield* readBody(request);

    if (body instanceof Response) {
      return body;
    }

    if (path === platformCheckPath) {
      return Response.json({ incompatible: yield* service.check(body) });
    }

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
        ? ["users", "platform", "rollbackPlatform", "clearAliases"]
        : ["artifact", "fork", "remove", "rollback", "share"];

    if (!fields.some((field) => Object.hasOwn(command, field))) {
      return errorResponse(400, {
        code: "invalid_request",
        error: `This command is not accepted at ${path}`,
      });
    }

    if (uploadedFromOutside(request, command)) {
      return errorResponse(400, {
        code: "invalid_request",
        error:
          "The instance installs only what it built: send the source to POST /builds with deploy: true",
      });
    }

    if (!withinScope(token, command)) {
      return outOfScope();
    }

    const intent = yield* service.deploy(body, callerOf(token));

    return Response.json(statusOf(intent));
  },
  Effect.match({
    onFailure: (error): Response =>
      statusErrorResponse(error.status, error.message),
    onSuccess: (response): Response => response,
  })
);

const serveConnections = Effect.fn("serveConnections")(
  function* serveConnections<R>(
    service: DeploymentService<R>,
    request: Request,
    token: AccessToken
  ) {
    const url = new URL(request.url);
    const caller = { admin: isAdmin(token), name: token.user };

    if (url.pathname === "/connections" && request.method === "GET") {
      const connections = yield* service.connections;

      return Response.json({
        connections: connections.filter(
          (connection) =>
            caller.admin || connection.shared || connection.owner === token.user
        ),
        token: token.name,
        user: token.user,
      });
    }

    const linked = (view: { readonly status: string }, requestId: string) => ({
      requestId,
      url:
        view.status === "pending"
          ? new URL(`/connect/${requestId}`, url).href
          : null,
      ...view,
    });

    if (
      request.method === "POST" &&
      (url.pathname === "/connections" ||
        url.pathname === "/connections/requests")
    ) {
      const body = yield* Effect.tryPromise({
        catch: () =>
          new DeploymentError({
            message: "Unreadable connection",
            status: 400,
          }),
        try: request.text.bind(request),
      });

      if (body.length > 64 * 1024) {
        return tooLarge();
      }

      if (url.pathname === "/connections") {
        return Response.json(yield* service.connect(caller, body));
      }

      const { requestId, ...view } = yield* service.requestConnection(
        caller,
        body
      );

      return Response.json(linked(view, requestId));
    }

    const requestId = /^\/connections\/requests\/(?<id>[\w-]{43})$/u.exec(
      url.pathname
    )?.groups?.id;

    if (requestId !== undefined && request.method === "GET") {
      return Response.json(
        linked(yield* service.connectionLink(requestId, caller), requestId)
      );
    }

    const target =
      /^\/connections\/(?<provider>[a-z-]{1,32})\/(?<name>[a-z0-9][a-z0-9-]{0,63})$/u.exec(
        url.pathname
      )?.groups;

    if (
      request.method !== "DELETE" ||
      target?.provider === undefined ||
      target.name === undefined
    ) {
      return notFound();
    }

    return Response.json(
      yield* service.disconnect(
        caller,
        target.provider,
        target.name,
        url.searchParams.get("owner") ?? token.user
      )
    );
  },
  Effect.catchTag("DeploymentError", ({ message, status }) =>
    Effect.succeed(statusErrorResponse(status, message))
  )
);

const NewUser = Schema.fromJsonString(
  Schema.Struct({
    admin: Schema.optionalKey(Schema.Boolean),
    name: Schema.String,
  })
);

const NewToken = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    user: Schema.optionalKey(Schema.String),
  })
);

const serveUsers = Effect.fn("serveUsers")(
  function* serveUsers<R>(
    service: DeploymentService<R>,
    request: Request,
    token: AccessToken
  ) {
    const url = new URL(request.url);
    const caller = callerOf(token);

    const linked = (issued: {
      readonly expiresAt: number;
      readonly name: string;
      readonly requestId: string;
    }) => ({
      expiresAt: issued.expiresAt,
      token: issued.name,
      url: new URL(`/t/${issued.requestId}`, url).href,
    });

    const body = <S extends Schema.Top & { readonly DecodingServices: never }>(
      schema: S
    ) =>
      Effect.tryPromise({
        catch: () =>
          new DeploymentError({ message: "Unreadable body", status: 400 }),
        try: request.text.bind(request),
      }).pipe(
        Effect.flatMap((text) =>
          Schema.decodeUnknownEffect(schema)(text).pipe(
            Effect.mapError(
              (issue) =>
                new DeploymentError({ message: issue.message, status: 400 })
            )
          )
        )
      );

    if (url.pathname === "/users" && request.method === "GET") {
      const users = yield* service.users;

      return Response.json({
        token: token.name,
        user: token.user,
        users: Object.entries(users)
          .filter(([name]) => caller.admin || name === token.user)
          .map(([name, { admin, tokens }]) => ({
            admin: admin === true,
            name,
            tokens: Object.keys(tokens).toSorted(),
          })),
      });
    }

    if (url.pathname === "/users" && request.method === "POST") {
      const { admin, name } = yield* body(NewUser);

      return Response.json(
        linked(
          yield* service.issueToken(caller, name, "default", {
            admin: admin === true,
            create: true,
          })
        )
      );
    }

    if (url.pathname === "/tokens" && request.method === "POST") {
      const { name, user } = yield* body(NewToken);

      return Response.json(
        linked(yield* service.issueToken(caller, user ?? token.user, name))
      );
    }

    const revoked =
      /^\/tokens\/(?<user>[a-z0-9-]{1,39})\/(?<label>[a-z0-9-]{1,64})$/u.exec(
        url.pathname
      )?.groups;

    if (
      request.method === "DELETE" &&
      revoked?.user !== undefined &&
      revoked.label !== undefined
    ) {
      return Response.json(
        yield* service.revokeToken(caller, revoked.user, revoked.label)
      );
    }

    return notFound();
  },
  Effect.catchTag("DeploymentError", ({ message, status }) =>
    Effect.succeed(statusErrorResponse(status, message))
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

const tokenLinkPath = /^\/t\/(?<id>[\w-]{43})$/u;

export const serveTokenLink = Effect.fn("serveTokenLink")(
  function* serveTokenLink<R>(
    service: DeploymentService<R>,
    request: Request
  ): Effect.fn.Return<Response, never, R> {
    const requestId = tokenLinkPath.exec(new URL(request.url).pathname)?.groups
      ?.id;

    if (requestId === undefined) {
      return formPage(404, "<h1>Not found</h1>");
    }

    if (request.method === "GET") {
      return formPage(
        200,
        '<h1>Your Scwrap token</h1><p>The token shows once. Open it only where you can copy it into your agent, CI secret or password manager.</p><form method="post"><button type="submit">Show the token</button></form>'
      );
    }

    if (request.method !== "POST") {
      return formPage(404, "<h1>Not found</h1>");
    }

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
  }
);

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

const connectFormPath = /^\/connect\/(?<id>[\w-]{43})$/u;

export const serveConnectForm = Effect.fn("serveConnectForm")(
  function* serveConnectForm<R>(
    service: DeploymentService<R>,
    request: Request,
    probe: KeyProbe = fetchProbe
  ): Effect.fn.Return<Response, never, R> {
    const requestId = connectFormPath.exec(new URL(request.url).pathname)
      ?.groups?.id;

    if (
      requestId === undefined ||
      (request.method !== "GET" && request.method !== "POST")
    ) {
      return formPage(404, "<h1>Not found</h1>");
    }

    const answer = yield* Effect.gen(function* answer() {
      const link = yield* service.connectionLink(requestId, null);

      const describe = (view: typeof link) =>
        `<dl><dt>Provider</dt><dd>${escapeHtml(view.provider)}</dd><dt>Name</dt><dd>${escapeHtml(view.name ?? "default, or the first free default-2, default-3, …")}</dd><dt>For the token</dt><dd>${escapeHtml(view.owner)}${view.shared ? ", shared with every token" : ""}</dd>${Object.entries(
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

      if (request.method === "GET") {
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
  }
);

export const serveDeploymentRequest = Effect.fn("serveDeploymentRequest")(
  function* serveDeploymentRequest<R>(
    service: DeploymentService<R>,
    request: Request,
    tokens: readonly AccessToken[]
  ): Effect.fn.Return<Response, never, R> {
    const authorized = yield* authorizedToken(request, tokens);

    if (Option.isNone(authorized)) {
      return unauthorized();
    }

    const path = new URL(request.url).pathname;

    if (path === "/connections" || path.startsWith("/connections/")) {
      return yield* serveConnections(service, request, authorized.value);
    }

    if (
      path === "/users" ||
      path === "/tokens" ||
      path.startsWith("/tokens/")
    ) {
      return yield* serveUsers(service, request, authorized.value);
    }

    if (!path.startsWith("/secrets/")) {
      return yield* serveDeploymentRoutes(service, request, authorized.value);
    }

    if (!isAdmin(authorized.value)) {
      return outOfScope();
    }

    return yield* rotateSecret(service, path, request);
  }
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
