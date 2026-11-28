import { NodeHttpClient } from "@effect/platform-node";
import { ProxiedHttpClient } from "@scwrap/domain";
import type { ProxyRoute } from "@scwrap/domain";
import { Config, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient } from "effect/http";

const ProxySettings = Config.all({
  groups: Config.option(
    Config.schema(
      Schema.String.check(Schema.isPattern(/^[A-Z0-9_]+(?:\+[A-Z0-9_]+)*$/u)),
      "SCWRAP_PROXY_GROUPS"
    )
  ),
  hostname: Config.String("APIFY_PROXY_HOSTNAME").pipe(
    Config.withDefault("proxy.apify.com")
  ),
  password: Config.Redacted("APIFY_PROXY_PASSWORD"),
  port: Config.Port("APIFY_PROXY_PORT").pipe(Config.withDefault(8000)),
  run: Config.option(Config.String("SCWRAP_RUN_ID")),
  shared: Config.String("ACTOR_RUN_ID").pipe(Config.withDefault("local")),
});

export const proxyConfiguration = Effect.fn("ApifyProxy.configuration")(
  function* proxyConfiguration(proxyRoute: ProxyRoute) {
    const { groups, hostname, password, port, run, shared } =
      yield* ProxySettings;

    const country = proxyRoute.country ?? null;
    const session = proxyRoute.session ?? "run";

    const sessionId =
      session === "shared" ? shared : Option.getOrElse(run, () => shared);

    const username = [
      ...Option.match(groups, {
        onNone: () => [],
        onSome: (name) => [`groups-${name}`],
      }),
      `session-${sessionId.replaceAll(/\W/gu, "").slice(0, 50)}`,
      ...(country === null ? [] : [`country-${country}`]),
    ].join(",");

    const egress = {
      "proxy.provider": "apify-proxy",
      "proxy.session": session,
      ...(country === null ? undefined : { "proxy.country": country }),
      ...Option.match(groups, {
        onNone: () => ({}),
        onSome: (name) => ({ "proxy.groups": name }),
      }),
    };

    return { egress, password, server: `http://${hostname}:${port}`, username };
  }
);

const route = Effect.fn("ApifyProxy.route")(function* route(
  proxyRoute: ProxyRoute
) {
  const { egress, password, server, username } = yield* proxyConfiguration(
    proxyRoute
  ).pipe(Effect.orDie);

  const proxy = new URL(server);
  proxy.username = username;
  proxy.password = Redacted.value(password);

  const agent = yield* NodeHttpClient.makeAgent({
    proxyEnv: { HTTPS_PROXY: proxy.href, HTTP_PROXY: proxy.href },
  });

  const client = yield* NodeHttpClient.makeNodeHttp.pipe(
    Effect.provideService(NodeHttpClient.HttpAgent, agent)
  );

  return HttpClient.transform(client, (response) =>
    Effect.andThen(Effect.annotateCurrentSpan(egress), response)
  );
});

export const apifyProxy = Layer.succeed(ProxiedHttpClient, { route });
