import { CountryCode } from "@scwrap/domain";
import type {
  FrontDeskBrowserProvider,
  FrontDeskFirecrawlProvider,
  InstanceCredentialsService,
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

    return Object.hasOwn(table, scraperId) ? (table[scraperId] ?? {}) : {};
  }
);

const Capability = Schema.Literals([
  "proxy:apify",
  "browser:browser-run",
  "browser:browser-use",
  "ai:workers-ai",
  "firecrawl:cloud",
  "firecrawl:self-hosted",
]);

export const Grants = Schema.Record(Schema.String, Schema.Array(Capability));

export const scraperGrants = (table: string | undefined, scraperId: string) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(Grants))(table ?? "{}").pipe(
    Option.filter((grants) => Object.hasOwn(grants, scraperId)),
    Option.flatMapNullishOr((grants) => grants[scraperId]),
    Option.getOrElse((): readonly (typeof Capability.Type)[] => [])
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
}

const annotateCall = Effect.fnUntraced(function* annotateCall(
  identity: CredentialsIdentity,
  capability: typeof Capability.Type
) {
  yield* Effect.annotateCurrentSpan({
    "scwrap.capability": capability,
    "scwrap.connection": capability,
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
  readonly BROWSER_USE_API_KEY?: string | undefined;
  readonly GRANTS?: string | undefined;
  readonly RELEASE_ENV?: string | undefined;
  readonly relay: (request: Request) => Promise<Response>;
}

const refused = (reason: string) => () => new CredentialsRefused({ reason });

const nullBodyStatuses = new Set([204, 205, 304]);

const RelayedHeaders = Schema.fromJsonString(
  Schema.Array(Schema.Tuple([Schema.String, Schema.String]))
);

const granted = Effect.fn("Credentials.grant")(function* granted(
  env: FrontDeskEnvironment,
  scraperId: string,
  capability: typeof Capability.Type
) {
  const grants = yield* Schema.decodeEffect(Schema.fromJsonString(Grants))(
    env.GRANTS ?? "{}"
  ).pipe(Effect.mapError(refused("The instance's GRANTS table is invalid")));

  const held =
    Object.hasOwn(grants, scraperId) &&
    grants[scraperId]?.includes(capability) === true;

  return held
    ? capability
    : yield* new CredentialsRefused({
        reason: `Scraper ${scraperId} holds no grant for ${capability}`,
      });
});

const releaseSettings = (env: FrontDeskEnvironment) =>
  Schema.decodeEffect(ReleaseEnv)(env.RELEASE_ENV ?? "{}").pipe(
    Effect.mapError(refused("RELEASE_ENV is not a JSON object"))
  );

const relayProxy = Effect.fnUntraced(function* relayProxy(
  env: FrontDeskEnvironment,
  identity: CredentialsIdentity,
  request: Request,
  route: ProxyRoute
) {
  yield* annotateCall(identity, "proxy:apify");
  yield* granted(env, identity.scraperId, "proxy:apify");

  const settings = yield* releaseSettings(env);

  const endpoint = yield* apifyProxyEndpoint(route).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        ...settings,
        SCWRAP_RUN_ID: identity.runId,
      })
    ),
    Effect.mapError(refused("Apify Proxy is not configured on the instance"))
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

  for (const [name, value] of request.headers) {
    forwarded.append(`${relayHeader.forwarded}${name}`, value);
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

  for (const [name, value] of headers) {
    responseHeaders.append(name, value);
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

  const relayed = yield* relayProxy(env, identity, request, route).pipe(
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

const browserUseKey = (env: FrontDeskEnvironment) =>
  Effect.fromNullishOr(env.BROWSER_USE_API_KEY).pipe(
    Effect.map(Redacted.make),
    Effect.mapError(refused("Browser Use is not configured on the instance"))
  );

export interface OpenedBrowserSession {
  readonly id: string;
  readonly expiresAt: number;
}

export const browserOpen = Effect.fn("Credentials.browserOpen")(
  function* browserOpen(
    env: FrontDeskEnvironment,
    identity: CredentialsIdentity,
    provider: FrontDeskBrowserProvider,
    options: Parameters<InstanceCredentialsService["browserOpen"]>[1],
    record: (
      session: OpenedBrowserSession
    ) => Effect.Effect<boolean, Cause.UnknownError>
  ): Effect.fn.Return<
    { readonly cdpUrl: string | null; readonly id: string | null },
    CredentialsRefused,
    HttpClient.HttpClient
  > {
    const capability = yield* Schema.decodeUnknownEffect(Capability)(
      `browser:${provider}`
    ).pipe(Effect.mapError(refused(`Unknown browser provider ${provider}`)));

    yield* annotateCall(identity, capability);
    yield* granted(env, identity.scraperId, capability);

    if (capability === "browser:browser-run") {
      return { cdpUrl: null, id: null };
    }

    const { country, timeoutMinutes = 10 } = yield* Schema.decodeUnknownEffect(
      BrowserRequest
    )(options).pipe(Effect.mapError(refused("Invalid browser options")));

    const key = yield* browserUseKey(env);

    const session = yield* openBrowserUse(key, {
      country,
      timeoutMinutes,
    }).pipe(Effect.mapError(refused("Browser Use session creation failed")));

    const recorded = yield* record({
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

    return { cdpUrl: Redacted.value(session.cdpUrl), id: session.id };
  }
);

export interface ClosingBrowserSession {
  readonly identity: CredentialsIdentity;
  readonly openedAt: number;
}

const minutes = (millis: number) => Math.round(millis / 600) / 100;

export const browserClose = Effect.fn("Credentials.browserClose")(
  function* browserClose(
    env: FrontDeskEnvironment,
    id: string | null,
    session?: ClosingBrowserSession
  ) {
    if (session !== undefined) {
      yield* annotateCall(
        session.identity,
        id === null ? "browser:browser-run" : "browser:browser-use"
      );
    }

    if (id === null) {
      if (session !== undefined) {
        yield* annotateUsage({
          minutes: minutes((yield* Clock.currentTimeMillis) - session.openedAt),
        });
      }

      return;
    }

    const usage = yield* stopBrowserUse(yield* browserUseKey(env), id).pipe(
      Effect.mapError(
        refused(
          `Browser Use session ${id} could not be stopped; its timeout remains active`
        )
      )
    );

    yield* annotateUsage({
      bytes: Math.round(usage.proxyUsedMb * 1_000_000),
      minutes: usage.millis === undefined ? undefined : minutes(usage.millis),
    });
  }
);

export const aiFetch = Effect.fn("Credentials.aiFetch")(function* aiFetch(
  env: FrontDeskEnvironment,
  identity: CredentialsIdentity,
  request: Request,
  send: (request: Request) => Promise<Response>
): Effect.fn.Return<Response, CredentialsRefused> {
  yield* annotateCall(identity, "ai:workers-ai");
  yield* granted(env, identity.scraperId, "ai:workers-ai");

  const settings = yield* releaseSettings(env);

  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_AI_TOKEN: token } =
    settings;

  if (account === undefined || token === undefined) {
    return yield* new CredentialsRefused({
      reason: "Workers AI is not configured on the instance",
    });
  }

  const allowed = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/`;

  if (!request.url.startsWith(allowed)) {
    return yield* new CredentialsRefused({
      reason: `ai:workers-ai reaches only the instance account's Workers AI API, not ${new URL(request.url).origin}${new URL(request.url).pathname}`,
    });
  }

  const headers = new Headers(request.headers);
  headers.set("authorization", `Bearer ${token}`);

  // oxlint-disable-next-line typescript/promise-function-async -- arrayBuffer is the Request body's Promise boundary.
  const body = yield* Effect.promise(() => request.arrayBuffer());

  const response = yield* Effect.tryPromise({
    catch: refused("Workers AI is unreachable"),
    // oxlint-disable-next-line typescript/promise-function-async -- send is the Worker's fetch, a Promise boundary.
    try: () =>
      send(
        new Request(request.url, {
          body: request.method === "GET" ? null : body,
          headers,
          method: request.method,
        })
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

const firecrawlTarget = (
  provider: FrontDeskFirecrawlProvider,
  settings: Readonly<Record<string, string>>
) => {
  if (provider === "cloud") {
    const token = settings.FIRECRAWL_API_KEY;

    return token === undefined
      ? undefined
      : { origin: "https://api.firecrawl.dev", token };
  }

  const base = URL.parse(settings.FIRECRAWL_SELF_HOSTED_URL ?? "");

  return base === null || !/^https?:$/u.test(base.protocol)
    ? undefined
    : {
        origin: base.href.replace(/\/+$/u, ""),
        token: settings.FIRECRAWL_SELF_HOSTED_TOKEN,
      };
};

export const firecrawlFetch = Effect.fn("Credentials.firecrawlFetch")(
  function* firecrawlFetch(
    env: FrontDeskEnvironment,
    identity: CredentialsIdentity,
    provider: FrontDeskFirecrawlProvider,
    request: Request,
    send: (request: Request) => Promise<Response>
  ): Effect.fn.Return<Response, CredentialsRefused> {
    const capability = yield* Schema.decodeUnknownEffect(Capability)(
      `firecrawl:${provider}`
    ).pipe(Effect.mapError(refused(`Unknown Firecrawl provider ${provider}`)));

    yield* annotateCall(identity, capability);
    yield* granted(env, identity.scraperId, capability);

    const target = firecrawlTarget(provider, yield* releaseSettings(env));

    if (target === undefined) {
      return yield* new CredentialsRefused({
        reason: `${capability} is not configured on the instance`,
      });
    }

    const { pathname } = new URL(request.url);

    if (request.method !== "POST" || !firecrawlPaths.has(pathname)) {
      return yield* new CredentialsRefused({
        reason: `${capability} reaches only POST /v2/scrape and POST /v2/map, not ${request.method} ${pathname}`,
      });
    }

    const headers = new Headers(request.headers);
    headers.delete("authorization");

    if (target.token !== undefined) {
      headers.set("authorization", `Bearer ${target.token}`);
    }

    // oxlint-disable-next-line typescript/promise-function-async -- arrayBuffer is the Request body's Promise boundary.
    const body = yield* Effect.promise(() => request.arrayBuffer());

    const response = yield* Effect.tryPromise({
      catch: refused(`Firecrawl is unreachable for ${capability}`),
      // oxlint-disable-next-line typescript/promise-function-async -- send is the Worker's fetch, a Promise boundary.
      try: () =>
        send(
          new Request(`${target.origin}${pathname}`, {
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

    if (provider === "cloud") {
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
