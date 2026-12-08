import type { ConnectionProvider } from "@scwrap/deploy/protocol";
import { CountryCode } from "@scwrap/domain";
import type {
  BrowserOpenOptions,
  FrontDeskBrowserProvider,
  ProxyRoute,
} from "@scwrap/domain";
import { apifyProxyEndpoint } from "@scwrap/platform-apify";
import {
  Clock,
  ConfigProvider,
  Effect,
  Exit,
  Function,
  Option,
  Redacted,
  Schema,
} from "effect";
import type { Cause } from "effect";
import type { HttpClient } from "effect/http";

import { openBrowserUse, stopBrowserUse } from "./browser-use.js";
import {
  connectionBinding,
  sharedOwner,
  StoredConnection,
} from "./connection-binding.js";
import { relayHeader } from "./relay-protocol.js";

const ReleaseEnv = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.String)
);

const frontDeskHeld: ReadonlySet<string> = new Set([
  "APIFY_PROXY_HOSTNAME",
  "APIFY_PROXY_PASSWORD",
  "APIFY_PROXY_PORT",
  "BROWSER_USE_API_KEY",
  "CLOUDFLARE_AI_TOKEN",
  "FIRECRAWL_API_KEY",
  "FIRECRAWL_SELF_HOSTED_TOKEN",
  "FIRECRAWL_SELF_HOSTED_URL",
  "SCWRAP_PROXY_GROUPS",
]);

const ScraperSettings = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))
);

export interface SettingsEnvironment {
  readonly RELEASE_ENV?: string | undefined;
  readonly SCRAPER_SETTINGS?: string | undefined;
}

export const scraperSettings = Effect.fn("Credentials.settings")(
  function* scraperSettings(env: SettingsEnvironment, scraperId: string) {
    if (env.SCRAPER_SETTINGS === undefined) {
      const shared = yield* Schema.decodeEffect(ReleaseEnv)(
        env.RELEASE_ENV ?? "{}"
      );

      return Object.fromEntries(
        Object.entries(shared).filter(([name]) => !frontDeskHeld.has(name))
      );
    }

    const table = yield* Schema.decodeEffect(ScraperSettings)(
      env.SCRAPER_SETTINGS
    );

    const bare = scraperId.startsWith("scwrap/")
      ? scraperId.slice("scwrap/".length)
      : scraperId;

    if (Object.hasOwn(table, scraperId)) {
      return table[scraperId] ?? {};
    }

    return Object.hasOwn(table, bare) ? (table[bare] ?? {}) : {};
  }
);

export class CredentialsRefused extends Schema.TaggedError<CredentialsRefused>()(
  "CredentialsRefused",
  { reason: Schema.String }
) {
  override get message() {
    return this.reason;
  }
}

export interface CredentialsIdentity {
  readonly scraperId: string;
  readonly runId: string;
  readonly tokenName: string;
  readonly deployedBy: string | null;
  readonly connectionOwner: string | null;
}

const connectionLabel = (
  provider: typeof ConnectionProvider.Type,
  connection: {
    readonly owner: string;
    readonly name: string;
    readonly shared?: boolean;
  }
) =>
  `${provider}/${connection.shared === true ? sharedOwner : connection.owner}/${connection.name}`;

const annotateCall = Effect.fnUntraced(function* annotateCall(
  identity: CredentialsIdentity,
  provider: typeof ConnectionProvider.Type,
  connection: string
) {
  yield* Effect.annotateCurrentSpan({
    "scwrap.capability": provider,
    "scwrap.connection": connection,
    "scwrap.result.id": identity.runId,
    "scwrap.scraper": identity.scraperId,
    "scwrap.token.name": identity.tokenName,
  });

  if (identity.deployedBy !== null) {
    yield* Effect.annotateCurrentSpan(
      "scwrap.deployed_by",
      identity.deployedBy
    );
  }
});

const annotateUsage = (usage: Readonly<Record<string, number | undefined>>) =>
  Effect.forEach(
    Object.entries(usage),
    ([name, value]) =>
      value === undefined
        ? Effect.void
        : Effect.annotateCurrentSpan(`scwrap.usage.${name}`, value),
    { discard: true }
  );

const jsonAnswer = <
  S extends Schema.Top & { readonly DecodingServices: never },
>(
  response: Response,
  schema: S
) =>
  response.ok &&
  (response.headers.get("content-type") ?? "").includes("application/json")
    ? // oxlint-disable-next-line typescript/promise-function-async -- text reads a cloned response body, a Promise boundary.
      Effect.tryPromise(() => response.clone().text()).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.fromJsonString(schema))
        ),
        Effect.option
      )
    : Effect.succeedNone;

const TokenUsage = Schema.Struct({
  completion_tokens: Schema.optional(Schema.Finite),
  input_tokens: Schema.optional(Schema.Finite),
  output_tokens: Schema.optional(Schema.Finite),
  prompt_tokens: Schema.optional(Schema.Finite),
});

const AiAnswer = Schema.Struct({
  result: Schema.optional(
    Schema.Struct({ usage: Schema.optional(TokenUsage) })
  ),
  usage: Schema.optional(TokenUsage),
});

const FirecrawlAnswer = Schema.Struct({
  creditsUsed: Schema.optional(Schema.Finite),
  data: Schema.optional(
    Schema.Struct({
      metadata: Schema.optional(
        Schema.Struct({ creditsUsed: Schema.optional(Schema.Finite) })
      ),
    })
  ),
});

export interface FrontDeskEnvironment {
  readonly secret: (name: string) => string | undefined;
  readonly relay: (request: Request) => Promise<Response>;
}

const refused = (reason: string) => () => new CredentialsRefused({ reason });

const nullBodyStatuses = new Set([204, 205, 304]);

const RelayedHeaders = Schema.fromJsonString(
  Schema.Array(Schema.Tuple([Schema.String, Schema.String]))
);

const sharedConnectionBinding = (
  provider: typeof ConnectionProvider.Type,
  name: string
) => connectionBinding(provider, sharedOwner, name);

const decodeStored = Schema.decodeUnknownOption(StoredConnection);

const legacyConnection = (
  env: FrontDeskEnvironment,
  provider: typeof ConnectionProvider.Type
) => {
  const legacy = Schema.decodeUnknownOption(ReleaseEnv)(
    env.secret("RELEASE_ENV") ?? "{}"
  ).pipe(Option.getOrElse((): Readonly<Record<string, string>> => ({})));

  const secret: Readonly<Record<string, string | undefined>> = {
    "apify-proxy": {
      groups: legacy.SCWRAP_PROXY_GROUPS,
      hostname: legacy.APIFY_PROXY_HOSTNAME,
      key: legacy.APIFY_PROXY_PASSWORD,
      port: legacy.APIFY_PROXY_PORT,
    },
    "browser-run": {},
    "browser-use": { key: env.secret("BROWSER_USE_API_KEY") },
    firecrawl: {
      key: legacy.FIRECRAWL_API_KEY ?? legacy.FIRECRAWL_SELF_HOSTED_TOKEN,
      url: legacy.FIRECRAWL_SELF_HOSTED_URL,
    },
    "workers-ai": {
      account: legacy.CLOUDFLARE_ACCOUNT_ID,
      key: legacy.CLOUDFLARE_AI_TOKEN,
    },
  }[provider];

  const present = Object.fromEntries(
    Object.entries(secret ?? {}).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && entry[1] !== ""
    )
  );

  return provider === "browser-run" || Object.keys(present).length > 0
    ? Option.some({
        binding: "legacy",
        name: "default",
        owner: "legacy",
        secret: present,
        shared: true,
      })
    : Option.none();
};

export interface ResolvedConnection {
  readonly binding: string;
  readonly name: string;
  readonly owner: string;
  readonly secret: Readonly<Record<string, string>>;
  readonly shared: boolean;
}

export const resolveConnection = Effect.fnUntraced(function* resolveConnection(
  env: FrontDeskEnvironment,
  identity: CredentialsIdentity,
  provider: typeof ConnectionProvider.Type,
  name: string
): Effect.fn.Return<ResolvedConnection, CredentialsRefused> {
  const bindings = [
    ...(identity.connectionOwner === null
      ? []
      : [yield* connectionBinding(provider, identity.connectionOwner, name)]),
    yield* sharedConnectionBinding(provider, name),
  ];

  const found = bindings
    .map((binding) =>
      decodeStored(env.secret(binding) ?? "").pipe(
        Option.map((stored) => ({ ...stored, binding }))
      )
    )
    .find(Option.isSome);

  const resolved =
    found ??
    (name === "default" ? legacyConnection(env, provider) : Option.none());

  if (Option.isNone(resolved)) {
    return yield* new CredentialsRefused({
      reason:
        identity.connectionOwner === null
          ? `No shared ${provider} connection named "${name}" reaches Scraper ${identity.scraperId}, which is shared or the instance's and so uses only shared connections; an admin adds one with scwrap connect ${provider} --share.`
          : `No ${provider} connection named "${name}" reaches Scraper ${identity.scraperId}: neither ${identity.connectionOwner}'s own nor a shared one. scwrap connect ${provider} adds one.`,
    });
  }

  yield* annotateCall(
    identity,
    provider,
    connectionLabel(provider, resolved.value)
  );

  return resolved.value;
});

const storedConnection = (env: FrontDeskEnvironment, binding: string) =>
  decodeStored(env.secret(binding) ?? "").pipe(
    Option.map((stored): ResolvedConnection => ({
      binding,
      name: stored.name,
      owner: stored.owner,
      secret: stored.secret,
      shared: stored.shared,
    }))
  );

export const heldKeys = (
  secret: FrontDeskEnvironment["secret"],
  bindings: readonly string[]
) =>
  bindings.map((binding) =>
    decodeStored(secret(binding) ?? "").pipe(
      Option.exists((stored) => (stored.secret.key ?? "") !== "")
    )
  );

const relayProxy = Effect.fnUntraced(function* relayProxy(
  env: FrontDeskEnvironment,
  identity: CredentialsIdentity,
  name: string,
  request: Request,
  route: ProxyRoute
) {
  const { secret } = yield* resolveConnection(
    env,
    identity,
    "apify-proxy",
    name
  );

  const endpoint = yield* apifyProxyEndpoint(route).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        APIFY_PROXY_HOSTNAME: secret.hostname,
        APIFY_PROXY_PASSWORD: secret.key,
        APIFY_PROXY_PORT: secret.port,
        SCWRAP_PROXY_GROUPS: secret.groups,
        SCWRAP_RUN_ID: identity.runId,
      })
    ),
    Effect.mapError(refused("The apify-proxy connection has no password"))
  );

  const proxy = new URL(endpoint.server);
  proxy.username = encodeURIComponent(endpoint.username);
  proxy.password = encodeURIComponent(Redacted.value(endpoint.password));

  // oxlint-disable-next-line typescript/promise-function-async -- arrayBuffer is the Request body's Promise boundary.
  const body = yield* Effect.promise(() => request.arrayBuffer());

  const forwarded = new Headers({
    [relayHeader.method]: request.method,
    [relayHeader.proxy]: proxy.href,
    [relayHeader.url]: request.url,
  });

  for (const [header, value] of request.headers) {
    forwarded.append(`${relayHeader.forwarded}${header}`, value);
  }

  const relayed = yield* Effect.tryPromise({
    catch: refused("The proxy relay is unavailable"),
    // oxlint-disable-next-line typescript/promise-function-async -- the relay is the proxy Container's fetch, a Promise boundary.
    try: () =>
      env.relay(
        new Request("http://relay/", {
          body,
          headers: forwarded,
          method: "POST",
        })
      ),
  });

  const failure = relayed.headers.get(relayHeader.error);
  const status = Number(relayed.headers.get(relayHeader.status));

  if (
    failure !== null ||
    !Number.isInteger(status) ||
    status < 200 ||
    status > 599
  ) {
    // oxlint-disable-next-line typescript/promise-function-async -- cancel is the response body's Promise boundary.
    yield* Effect.promise(() => relayed.body?.cancel() ?? Promise.resolve());

    return yield* new CredentialsRefused({
      reason: decodeURIComponent(
        failure ?? `The proxy relay answered HTTP ${relayed.status}`
      ),
    });
  }

  const headers = yield* Schema.decodeEffect(RelayedHeaders)(
    relayed.headers.get(relayHeader.headers) ?? "[]"
  ).pipe(Effect.mapError(refused("The proxy relay sent malformed headers")));

  yield* Effect.annotateCurrentSpan("http.status", status);
  yield* annotateUsage({ requests: 1 });

  const responseHeaders = new Headers();

  for (const [header, value] of headers) {
    responseHeaders.append(header, value);
  }

  return {
    body: nullBodyStatuses.has(status) ? null : relayed.body,
    headers: responseHeaders,
    sent: body.byteLength,
    status,
  };
});

const counted = (
  body: ReadableStream<Uint8Array>,
  onEnd: (bytes: number) => void
) => {
  const reader = body.getReader();
  let bytes = 0;

  return new ReadableStream<Uint8Array>({
    // oxlint-disable-next-line typescript/promise-function-async -- cancel is the relay body's Promise boundary.
    cancel: (reason) => {
      onEnd(bytes);

      return reader.cancel(reason);
    },
    // oxlint-disable-next-line typescript/promise-function-async -- pull is the response stream's Promise boundary.
    pull: (controller) =>
      Effect.runPromise(
        Effect.tryPromise(
          // oxlint-disable-next-line typescript/promise-function-async -- read is the relay body's Promise boundary.
          () => reader.read()
        ).pipe(
          Effect.match({
            onFailure: (error) => {
              onEnd(bytes);
              controller.error(error.cause);
            },
            onSuccess: (chunk) => {
              if (chunk.done) {
                onEnd(bytes);
                controller.close();
              } else {
                bytes += chunk.value.byteLength;
                controller.enqueue(chunk.value);
              }
            },
          })
        )
      ),
  });
};

export const proxyFetch = Effect.fnUntraced(function* proxyFetch(
  env: FrontDeskEnvironment,
  identity: CredentialsIdentity,
  name: string,
  request: Request,
  route: ProxyRoute,
  bodyEnded: () => void = Function.constVoid
): Effect.fn.Return<Response, CredentialsRefused> {
  const span = yield* Effect.makeSpan("Credentials.proxyFetch");
  const clock = yield* Clock.clockWith(Effect.succeed);
  let ended = false;

  const end = (exit: Exit.Exit<unknown, unknown>, bytes?: number) => {
    if (ended) {
      return;
    }

    ended = true;

    if (bytes !== undefined) {
      span.attribute("scwrap.usage.bytes", bytes);
    }

    span.end(clock.currentTimeNanosUnsafe(), exit);
    bodyEnded();
  };

  const relayed = yield* relayProxy(env, identity, name, request, route).pipe(
    Effect.withParentSpan(span),
    Effect.onExit((exit) =>
      Exit.isFailure(exit)
        ? Effect.sync(() => {
            end(exit);
          })
        : Effect.void
    )
  );

  const finished = (received: number) => {
    end(Exit.void, relayed.sent + received);
  };

  if (relayed.body === null) {
    finished(0);
  }

  return new Response(
    relayed.body === null ? null : counted(relayed.body, finished),
    {
      headers: relayed.headers,
      status: relayed.status,
    }
  );
});

const BrowserRequest = Schema.Struct({
  country: Schema.optional(CountryCode),
  timeoutMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ maximum: 240, minimum: 1 }))
  ),
});

const browserUseKey = (connection: ResolvedConnection) =>
  Effect.fromNullishOr(connection.secret.key).pipe(
    Effect.map(Redacted.make),
    Effect.mapError(refused("The browser-use connection has no API key"))
  );

export interface OpenedBrowserSession {
  readonly id: string;
  readonly expiresAt: number;
  readonly connection: string;
}

export const browserOpen = Effect.fn("Credentials.browserOpen")(
  function* browserOpen(
    env: FrontDeskEnvironment,
    identity: CredentialsIdentity,
    provider: FrontDeskBrowserProvider,
    name: string,
    options: BrowserOpenOptions,
    record: (
      session: OpenedBrowserSession
    ) => Effect.Effect<boolean, Cause.UnknownError>
  ): Effect.fn.Return<
    {
      readonly cdpUrl: string | null;
      readonly connection: string;
      readonly id: string | null;
      readonly label: string;
    },
    CredentialsRefused,
    HttpClient.HttpClient
  > {
    const known = yield* Schema.decodeUnknownEffect(
      Schema.Literals(["browser-run", "browser-use"])
    )(provider).pipe(
      Effect.mapError(refused(`Unknown browser provider ${provider}`))
    );

    const connection = yield* resolveConnection(env, identity, known, name);

    const label = connectionLabel(known, connection);

    if (known === "browser-run") {
      return { cdpUrl: null, connection: connection.binding, id: null, label };
    }

    const { country, timeoutMinutes = 10 } = yield* Schema.decodeUnknownEffect(
      BrowserRequest
    )(options).pipe(Effect.mapError(refused("Invalid browser options")));

    const key = yield* browserUseKey(connection);

    const session = yield* openBrowserUse(key, {
      country,
      timeoutMinutes,
    }).pipe(Effect.mapError(refused("Browser Use session creation failed")));

    const recorded = yield* record({
      connection: connection.binding,
      expiresAt:
        (yield* Clock.currentTimeMillis) + (timeoutMinutes + 1) * 60 * 1000,
      id: session.id,
    }).pipe(Effect.orElseSucceed(() => false));

    if (!recorded) {
      yield* stopBrowserUse(key, session.id).pipe(
        Effect.tapError(() =>
          Effect.logError(
            `Browser Use session ${session.id} could not be stopped; its timeout remains active`
          )
        ),
        Effect.ignore
      );

      return yield* new CredentialsRefused({
        reason:
          "The Run's owner did not record the Browser Use session, so it was stopped: the Run has ended or its owner is unavailable",
      });
    }

    return {
      cdpUrl: Redacted.value(session.cdpUrl),
      connection: connection.binding,
      id: session.id,
      label,
    };
  }
);

export interface ClosingBrowserSession {
  readonly identity: CredentialsIdentity;
  readonly label: string;
  readonly openedAt: number;
}

const minutes = (millis: number) => Math.round(millis / 600) / 100;

export const browserClose = Effect.fn("Credentials.browserClose")(
  function* browserClose(
    env: FrontDeskEnvironment,
    id: string | null,
    binding: string | undefined,
    session?: ClosingBrowserSession
  ) {
    if (session !== undefined) {
      yield* annotateCall(
        session.identity,
        id === null ? "browser-run" : "browser-use",
        session.label
      );
    }

    if (id === null) {
      if (session !== undefined) {
        yield* annotateUsage({
          minutes: minutes((yield* Clock.currentTimeMillis) - session.openedAt),
        });
      }

      return yield* Effect.void;
    }

    const connection = Option.orElse(
      storedConnection(
        env,
        binding ?? (yield* sharedConnectionBinding("browser-use", "default"))
      ),
      () => legacyConnection(env, "browser-use")
    );

    if (Option.isNone(connection)) {
      return yield* new CredentialsRefused({
        reason: `Browser Use session ${id} could not be stopped: its connection was removed; its timeout remains active`,
      });
    }

    const usage = yield* stopBrowserUse(
      yield* browserUseKey(connection.value),
      id
    ).pipe(
      Effect.mapError(
        refused(
          `Browser Use session ${id} could not be stopped; its timeout remains active`
        )
      )
    );

    return yield* annotateUsage({
      bytes: Math.round(usage.proxyUsedMb * 1_000_000),
      minutes: usage.millis === undefined ? undefined : minutes(usage.millis),
    });
  }
);

const workersAiPath =
  /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[^/]+\/ai\//u;

export const aiFetch = Effect.fn("Credentials.aiFetch")(function* aiFetch(
  env: FrontDeskEnvironment,
  identity: CredentialsIdentity,
  name: string,
  request: Request,
  send: (request: Request) => Promise<Response>
): Effect.fn.Return<Response, CredentialsRefused> {
  const { secret } = yield* resolveConnection(
    env,
    identity,
    "workers-ai",
    name
  );

  const { account, key } = secret;

  if (account === undefined || key === undefined) {
    return yield* new CredentialsRefused({
      reason: "The workers-ai connection has no account or token",
    });
  }

  if (!workersAiPath.test(request.url)) {
    return yield* new CredentialsRefused({
      reason: `workers-ai reaches only the Workers AI API, not ${new URL(request.url).origin}${new URL(request.url).pathname}`,
    });
  }

  const headers = new Headers(request.headers);
  headers.set("authorization", `Bearer ${key}`);

  // oxlint-disable-next-line typescript/promise-function-async -- arrayBuffer is the Request body's Promise boundary.
  const body = yield* Effect.promise(() => request.arrayBuffer());

  const response = yield* Effect.tryPromise({
    catch: refused("Workers AI is unreachable"),
    // oxlint-disable-next-line typescript/promise-function-async -- send is the Worker's fetch, a Promise boundary.
    try: () =>
      send(
        new Request(
          request.url.replace(
            workersAiPath,
            `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/`
          ),
          {
            body: request.method === "GET" ? null : body,
            headers,
            method: request.method,
          }
        )
      ),
  });

  const usage = (yield* jsonAnswer(response, AiAnswer)).pipe(
    Option.flatMapNullishOr((answer) => answer.usage ?? answer.result?.usage),
    Option.getOrElse((): typeof TokenUsage.Type => ({}))
  );

  yield* annotateUsage({
    calls: 1,
    input_tokens: usage.input_tokens ?? usage.prompt_tokens,
    output_tokens: usage.output_tokens ?? usage.completion_tokens,
  });

  return response;
});

const firecrawlPaths: ReadonlySet<string> = new Set(["/v2/map", "/v2/scrape"]);

export const firecrawlFetch = Effect.fn("Credentials.firecrawlFetch")(
  function* firecrawlFetch(
    env: FrontDeskEnvironment,
    identity: CredentialsIdentity,
    name: string,
    request: Request,
    send: (request: Request) => Promise<Response>
  ): Effect.fn.Return<Response, CredentialsRefused> {
    const { secret } = yield* resolveConnection(
      env,
      identity,
      "firecrawl",
      name
    );

    const base = URL.parse(secret.url ?? "https://api.firecrawl.dev");

    if (base === null || !/^https?:$/u.test(base.protocol)) {
      return yield* new CredentialsRefused({
        reason: "The firecrawl connection's url is not an HTTP URL",
      });
    }

    const { pathname } = new URL(request.url);

    if (request.method !== "POST" || !firecrawlPaths.has(pathname)) {
      return yield* new CredentialsRefused({
        reason: `firecrawl reaches only POST /v2/scrape and POST /v2/map, not ${request.method} ${pathname}`,
      });
    }

    const headers = new Headers(request.headers);
    headers.delete("authorization");

    if (secret.key !== undefined) {
      headers.set("authorization", `Bearer ${secret.key}`);
    }

    // oxlint-disable-next-line typescript/promise-function-async -- arrayBuffer is the Request body's Promise boundary.
    const body = yield* Effect.promise(() => request.arrayBuffer());

    const response = yield* Effect.tryPromise({
      catch: refused("Firecrawl is unreachable"),
      // oxlint-disable-next-line typescript/promise-function-async -- send is the Worker's fetch, a Promise boundary.
      try: () =>
        send(
          new Request(`${base.href.replace(/\/+$/u, "")}${pathname}`, {
            body,
            headers,
            method: "POST",
          })
        ),
    });

    const answered = (yield* jsonAnswer(response, FirecrawlAnswer)).pipe(
      Option.flatMapNullishOr(
        (answer) => answer.creditsUsed ?? answer.data?.metadata?.creditsUsed
      )
    );

    yield* annotateUsage({ calls: 1 });

    if (secret.url === undefined) {
      yield* Effect.annotateCurrentSpan({
        "scwrap.usage.credits": Option.getOrElse(answered, () =>
          response.ok ? 1 : 0
        ),
        "scwrap.usage.credits_estimated": Option.isNone(answered),
      });
    }

    return response;
  }
);
