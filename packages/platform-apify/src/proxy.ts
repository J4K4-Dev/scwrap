import type { ProxyRoute } from "@scwrap/domain";
import { Config, Effect, Option, Schema } from "effect";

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

export const apifyProxyEndpoint = Effect.fn("ApifyProxy.endpoint")(
  function* apifyProxyEndpoint(proxyRoute: ProxyRoute) {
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
