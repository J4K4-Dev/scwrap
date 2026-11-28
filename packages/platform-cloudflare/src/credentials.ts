import type { ProxyRoute } from "@scwrap/domain";
import { apifyProxyEndpoint } from "@scwrap/platform-apify";
import { ConfigProvider, Effect, Redacted, Schema } from "effect";

import { relayHeader } from "./relay-protocol.js";

export const ReleaseEnv = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.String)
);

export const frontDeskSettings: ReadonlySet<string> = new Set([
  "APIFY_PROXY_HOSTNAME",
  "APIFY_PROXY_PASSWORD",
  "APIFY_PROXY_PORT",
  "SCWRAP_PROXY_GROUPS",
]);

const Capability = Schema.Literals(["proxy:apify"]);

export const Grants = Schema.Record(Schema.String, Schema.Array(Capability));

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
}

export interface FrontDeskEnvironment {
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

export const proxyFetch = Effect.fn("Credentials.proxyFetch")(
  function* proxyFetch(
    env: FrontDeskEnvironment,
    identity: CredentialsIdentity,
    request: Request,
    route: ProxyRoute
  ): Effect.fn.Return<Response, CredentialsRefused> {
    yield* Effect.annotateCurrentSpan({
      "scwrap.capability": "proxy:apify",
      "scwrap.scraper": identity.scraperId,
    });
    yield* granted(env, identity.scraperId, "proxy:apify");

    const settings = yield* Schema.decodeEffect(ReleaseEnv)(
      env.RELEASE_ENV ?? "{}"
    ).pipe(Effect.mapError(refused("RELEASE_ENV is not a JSON object")));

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

    yield* Effect.annotateCurrentSpan({ "http.status": status });

    const responseHeaders = new Headers();

    for (const [name, value] of headers) {
      responseHeaders.append(name, value);
    }

    return new Response(nullBodyStatuses.has(status) ? null : relayed.body, {
      headers: responseHeaders,
      status,
    });
  }
);
