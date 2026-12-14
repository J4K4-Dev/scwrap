import { Config, Context, Effect, Layer, Option, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import type { ConnectedLayer } from "./index.js";
import type {
  FrontDeskBrowser,
  FrontDeskBrowserProvider,
  InstanceCredentialsService,
  ManagedProvider,
} from "./instance-credentials.js";
import type { CountryCode, ProxyRoute } from "./proxied-http-client.js";

export type ConnectionProvider = keyof ConnectionCalls;

export interface BrowserOpenOptions {
  readonly country?: typeof CountryCode.Type | undefined;
  readonly timeoutMinutes?: number | undefined;
}

export interface ConnectionCalls {
  readonly "apify-proxy": {
    readonly fetch: (request: Request, route: ProxyRoute) => Promise<Response>;
  };
  readonly "browser-run": {
    readonly open: (options: BrowserOpenOptions) => Promise<FrontDeskBrowser>;
  };
  readonly "browser-use": ConnectionCalls["browser-run"];
  readonly "oxylabs-browser": ConnectionCalls["browser-run"];
  readonly "oxylabs-residential": ConnectionCalls["apify-proxy"];
  readonly "oxylabs-scraper": ConnectionCalls["firecrawl"];
  readonly "oxylabs-web": ConnectionCalls["firecrawl"];
  readonly scraperapi: ConnectionCalls["firecrawl"];
  readonly surfsky: ConnectionCalls["browser-run"] &
    ConnectionCalls["firecrawl"];
  readonly firecrawl: {
    readonly fetch: (request: Request) => Promise<Response>;
  };
  readonly "workers-ai": {
    readonly fetch: (request: Request) => Promise<Response>;
  };
}

// oxlint-disable-next-line eslint/no-redeclare -- Connection names both the service type and its constructors, like Effect's own modules.
export interface Connection<P extends ConnectionProvider> {
  readonly provider: P;
  readonly named: (name: string) => ConnectionCalls[P];
}

export type AnyConnection = {
  readonly [P in ConnectionProvider]: Connection<P>;
}[ConnectionProvider];

const tagOf = <P extends ConnectionProvider>(provider: P) =>
  Context.Service<Connection<P>>(`@scwrap/domain/Connection/${provider}`);

const tags = {
  "apify-proxy": tagOf("apify-proxy"),
  "browser-run": tagOf("browser-run"),
  "browser-use": tagOf("browser-use"),
  firecrawl: tagOf("firecrawl"),
  "oxylabs-browser": tagOf("oxylabs-browser"),
  "oxylabs-residential": tagOf("oxylabs-residential"),
  "oxylabs-scraper": tagOf("oxylabs-scraper"),
  "oxylabs-web": tagOf("oxylabs-web"),
  scraperapi: tagOf("scraperapi"),
  surfsky: tagOf("surfsky"),
  "workers-ai": tagOf("workers-ai"),
};

const contextOf = (named: {
  readonly [P in ConnectionProvider]: Connection<P>["named"];
}) =>
  Context.make(tags["apify-proxy"], {
    named: named["apify-proxy"],
    provider: "apify-proxy",
  }).pipe(
    Context.add(tags["browser-run"], {
      named: named["browser-run"],
      provider: "browser-run",
    }),
    Context.add(tags["browser-use"], {
      named: named["browser-use"],
      provider: "browser-use",
    }),
    Context.add(tags.firecrawl, {
      named: named.firecrawl,
      provider: "firecrawl",
    }),
    Context.add(tags["oxylabs-browser"], {
      named: named["oxylabs-browser"],
      provider: "oxylabs-browser",
    }),
    Context.add(tags["oxylabs-residential"], {
      named: named["oxylabs-residential"],
      provider: "oxylabs-residential",
    }),
    Context.add(tags["oxylabs-scraper"], {
      named: named["oxylabs-scraper"],
      provider: "oxylabs-scraper",
    }),
    Context.add(tags["oxylabs-web"], {
      named: named["oxylabs-web"],
      provider: "oxylabs-web",
    }),
    Context.add(tags.scraperapi, {
      named: named.scraperapi,
      provider: "scraperapi",
    }),
    Context.add(tags.surfsky, { named: named.surfsky, provider: "surfsky" }),
    Context.add(tags["workers-ai"], {
      named: named["workers-ai"],
      provider: "workers-ai",
    })
  );

export class ConnectionUnavailable extends Schema.TaggedError<ConnectionUnavailable>()(
  "ConnectionUnavailable",
  { reason: Schema.String }
) {
  override get message() {
    return this.reason;
  }
}

const unavailable = (reason: string) => new ConnectionUnavailable({ reason });

const transportError =
  (request: HttpClientRequest.HttpClientRequest) => (cause: unknown) =>
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        cause,
        description: cause instanceof Error ? cause.message : String(cause),
        request,
      }),
    });

const httpClient = (
  send: (request: Request) => Promise<Response>,
  annotations?: Readonly<Record<string, string>>
) =>
  HttpClient.make((request, url) =>
    Effect.gen(function* throughConnection() {
      const web = yield* HttpClientRequest.toWeb(
        HttpClientRequest.setUrl(request, url)
      ).pipe(
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.InvalidUrlError({ cause, request }),
            })
        )
      );

      if (annotations !== undefined) {
        yield* Effect.annotateCurrentSpan(annotations);
      }

      const response = yield* Effect.tryPromise({
        catch: transportError(request),
        // oxlint-disable-next-line typescript/promise-function-async -- a connection's fetch is the front desk's RPC method or the local fetch, a Promise boundary.
        try: () => send(web),
      });

      return HttpClientResponse.fromWeb(request, response);
    })
  );

const setting = (provider: ConnectionProvider, name: string) =>
  Config.String(name).pipe(
    Effect.mapError(() =>
      unavailable(
        `${provider} outside an instance reads ${name} from the environment, which is not set`
      )
    )
  );

const optionalSetting = (name: string) =>
  Config.option(Config.String(name)).pipe(Effect.orDie);

const forwarded = Effect.fnUntraced(function* forwarded(
  request: Request,
  url: string,
  token: string | undefined
) {
  const headers = new Headers(request.headers);

  headers.delete("authorization");

  if (token !== undefined) {
    headers.set("authorization", `Bearer ${token}`);
  }

  // oxlint-disable-next-line typescript/promise-function-async -- arrayBuffer is the Request body's Promise boundary.
  const body = yield* Effect.promise(() => request.arrayBuffer());
  const fetch = yield* FetchHttpClient.Fetch;

  return yield* Effect.tryPromise({
    catch: (cause) =>
      unavailable(
        `${new URL(url).origin} is unreachable: ${cause instanceof Error ? cause.message : String(cause)}`
      ),
    // oxlint-disable-next-line typescript/promise-function-async -- fetch is the Promise boundary.
    try: () =>
      fetch(url, {
        body: request.method === "GET" ? null : body,
        headers,
        method: request.method,
      }),
  });
});

const workersAiPath =
  /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[^/]+\/ai\//u;

const localWorkersAi = Effect.fnUntraced(function* localWorkersAi(
  request: Request
) {
  const account = yield* setting("workers-ai", "CLOUDFLARE_ACCOUNT_ID");
  const token = yield* setting("workers-ai", "CLOUDFLARE_AI_TOKEN");

  if (!workersAiPath.test(request.url)) {
    return yield* unavailable(
      `workers-ai reaches only the Workers AI API, not ${request.url}`
    );
  }

  return yield* forwarded(
    request,
    request.url.replace(
      workersAiPath,
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/`
    ),
    token
  );
});

const localFirecrawl = Effect.fnUntraced(function* localFirecrawl(
  request: Request
) {
  const url = yield* optionalSetting("FIRECRAWL_URL");
  const key = yield* optionalSetting("FIRECRAWL_API_KEY");

  if (Option.isNone(url) && Option.isNone(key)) {
    return yield* unavailable(
      "firecrawl outside an instance reads FIRECRAWL_API_KEY, and FIRECRAWL_URL for a self-hosted Firecrawl, from the environment, which are not set"
    );
  }

  const origin = Option.match(url, {
    onNone: () => "https://api.firecrawl.dev",
    onSome: (value) => value.replace(/\/+$/u, ""),
  });

  const { pathname, search } = new URL(request.url);

  return yield* forwarded(
    request,
    `${origin}${pathname}${search}`,
    Option.getOrUndefined(key)
  );
});

const BrowserUseSession = Schema.Struct({
  cdpUrl: Schema.NonEmptyString,
  id: Schema.String,
});

const localBrowserUse = Effect.fnUntraced(function* localBrowserUse(
  options: BrowserOpenOptions,
  run: <A>(
    effect: Effect.Effect<A, ConnectionUnavailable, HttpClient.HttpClient>
  ) => Promise<A>
) {
  const key = yield* setting("browser-use", "BROWSER_USE_API_KEY");

  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(
      HttpClientRequest.prependUrl("https://api.browser-use.com/api/v4")
    ),
    HttpClient.mapRequest(
      HttpClientRequest.setHeader("X-Browser-Use-API-Key", key)
    ),
    HttpClient.filterStatusOk
  );

  const { country } = options;
  const lowerCountry = country === "GB" ? "uk" : country?.toLowerCase();

  const session = yield* client
    .execute(
      HttpClientRequest.post("/browsers").pipe(
        HttpClientRequest.bodyJsonUnsafe({
          proxyCountryCode: lowerCountry ?? null,
          timeout: options.timeoutMinutes ?? 10,
        })
      )
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(BrowserUseSession)),
      Effect.timeout("30 seconds"),
      Effect.mapError(() => unavailable("Browser Use session creation failed"))
    );

  const stop = client
    .execute(
      HttpClientRequest.patch(`/browsers/${session.id}`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ action: "stop" })
      )
    )
    .pipe(
      Effect.timeout("10 seconds"),
      Effect.mapError(() =>
        unavailable(
          `Browser Use session ${session.id} could not be stopped; its timeout remains active`
        )
      ),
      Effect.asVoid
    );

  const upgrade = session.cdpUrl.replace(/^ws/u, "http");
  const fetch = yield* FetchHttpClient.Fetch;

  return {
    session: {
      // oxlint-disable-next-line typescript/promise-function-async -- closing the session is a Promise boundary.
      close: () => run(stop),
      // oxlint-disable-next-line typescript/promise-function-async -- @cloudflare/playwright calls this Fetcher-shaped object.
      fetch: () => fetch(upgrade, { headers: { Upgrade: "websocket" } }),
    },
    sessionId: session.id,
  } satisfies FrontDeskBrowser;
});

const local = Layer.effectContext(
  Effect.gen(function* localConnections() {
    const context = yield* Effect.context();

    // oxlint-disable-next-line typescript/promise-function-async -- runPromiseWith is the Promise boundary every local connection call crosses.
    const run = <A>(
      effect: Effect.Effect<A, ConnectionUnavailable, HttpClient.HttpClient>
    ) =>
      Effect.runPromiseWith(context)(
        effect.pipe(Effect.provide(FetchHttpClient.layer))
      );

    const refuse =
      (reason: string): (() => Promise<never>) =>
      // oxlint-disable-next-line typescript/promise-function-async -- a refused call answers a rejected Promise, as the front desk's would.
      () =>
        run(Effect.fail(unavailable(reason)));

    const instanceOnly = (provider: ConnectionProvider) =>
      refuse(`${provider} requires a named connection on a Scwrap instance`);

    return contextOf({
      "apify-proxy": () => ({
        fetch: refuse(
          "apify-proxy reaches Apify Proxy through an instance's front desk; outside an instance use apifyProxy from @scwrap/platform-apify/node"
        ),
      }),
      "browser-run": () => ({
        open: refuse(
          "browser-run opens a Cloudflare Browser Run browser only inside a Scwrap instance"
        ),
      }),
      "browser-use": () => ({
        // oxlint-disable-next-line typescript/promise-function-async -- a connection call is a Promise boundary.
        open: (options) => run(localBrowserUse(options, run)),
      }),
      firecrawl: () => ({
        // oxlint-disable-next-line typescript/promise-function-async -- a connection call is a Promise boundary.
        fetch: (request) => run(localFirecrawl(request)),
      }),
      "oxylabs-browser": () => ({ open: instanceOnly("oxylabs-browser") }),
      "oxylabs-residential": () => ({
        fetch: instanceOnly("oxylabs-residential"),
      }),
      "oxylabs-scraper": () => ({ fetch: instanceOnly("oxylabs-scraper") }),
      "oxylabs-web": () => ({ fetch: instanceOnly("oxylabs-web") }),
      scraperapi: () => ({ fetch: instanceOnly("scraperapi") }),
      surfsky: () => ({
        fetch: instanceOnly("surfsky"),
        open: instanceOnly("surfsky"),
      }),
      "workers-ai": () => ({
        // oxlint-disable-next-line typescript/promise-function-async -- a connection call is a Promise boundary.
        fetch: (request) => run(localWorkersAi(request)),
      }),
    });
  })
);

export const Connection = {
  frontDesk: (desk: InstanceCredentialsService) => {
    const managed =
      (provider: ManagedProvider, name: string) =>
      // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
      (request: Request) =>
        desk.managedFetch(provider, name, request);

    const browser =
      (provider: FrontDeskBrowserProvider, name: string) =>
      // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
      (options: BrowserOpenOptions) =>
        desk.browserOpen(provider, name, options);

    return Layer.succeedContext(
      contextOf({
        "apify-proxy": (name) => ({
          // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
          fetch: (request, route) => desk.proxyFetch(name, request, route),
        }),
        "browser-run": (name) => ({ open: browser("browser-run", name) }),
        "browser-use": (name) => ({ open: browser("browser-use", name) }),
        firecrawl: (name) => ({
          // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
          fetch: (request) => desk.firecrawlFetch(name, request),
        }),
        "oxylabs-browser": (name) => ({
          open: browser("oxylabs-browser", name),
        }),
        "oxylabs-residential": (name) => ({
          // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
          fetch: (request, route) =>
            desk.proxyFetch(name, request, route, "oxylabs-residential"),
        }),
        "oxylabs-scraper": (name) => ({
          fetch: managed("oxylabs-scraper", name),
        }),
        "oxylabs-web": (name) => ({ fetch: managed("oxylabs-web", name) }),
        scraperapi: (name) => ({ fetch: managed("scraperapi", name) }),
        surfsky: (name) => ({
          fetch: managed("surfsky", name),
          open: browser("surfsky", name),
        }),
        "workers-ai": (name) => ({
          // oxlint-disable-next-line typescript/promise-function-async -- the front desk is an RPC stub, a Promise boundary.
          fetch: (request) => desk.aiFetch(name, request),
        }),
      })
    );
  },
  httpClient,
  layer: <
    P extends ConnectionProvider,
    Name extends string,
    ROut,
    E = never,
    RIn = never,
  >(
    provider: P,
    name: Name | undefined,
    make: (connection: ConnectionCalls[P]) => Layer.Layer<ROut, E, RIn>
  ): ConnectedLayer<P, Name, Layer.Layer<ROut, E, RIn | Connection<P>>> => {
    const connected = Layer.unwrap(
      Effect.gen(function* connected() {
        const connection = yield* tagOf(provider);

        return make(connection.named(name ?? "default"));
      })
    );

    // SAFETY: ConnectedLayer is exactly this Layer whenever the name typechecks; otherwise it is the type error that names the connection.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the name check lives only in the type, so the value is the Layer either way.
    return connected as never;
  },
  local,
  make: (named: Parameters<typeof contextOf>[0]) =>
    Layer.succeedContext(contextOf(named)),
  of: tagOf,
} as const;
