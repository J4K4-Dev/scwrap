import * as Cloudflare from "@alchemy.run/cloudflare";
import { edgeRules, hurdles } from "@scwrap/gym";
import * as Alchemy from "alchemy";
import { Stage } from "alchemy/Stage";
import { Config, Effect, Option } from "effect";

export default Alchemy.Stack(
  "ScwrapGym",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* gym() {
    if ((yield* Stage) !== "production") {
      return yield* Effect.die(
        "The gym has one stage, production, which serves gym.scwrap.dev or gym.<SCWRAP_GYM_ZONE>."
      );
    }

    const testZone = yield* Config.option(Config.String("SCWRAP_GYM_ZONE"));

    const botManagement = yield* Config.Boolean(
      "SCWRAP_GYM_BOT_MANAGEMENT"
    ).pipe(Config.withDefault(false));

    const host = Option.match(testZone, {
      onNone: () => "gym.scwrap.dev",
      onSome: (zone) => `gym.${zone}`,
    });

    const widget = yield* Cloudflare.Turnstile.Widget("Turnstile", {
      domains: [host],
      mode: "managed",
    });

    const site = yield* Cloudflare.Worker("Site", {
      domain: host,
      env: {
        GYM: Cloudflare.DurableObject("GYM", { className: "Gym" }),
        GYM_MODE: Option.isSome(testZone) ? "cloudflare" : "simulated",
        TURNSTILE_SECRET: widget.secret,
        TURNSTILE_SITE_KEY: widget.sitekey,
      },
      main: new URL("src/gym-worker.ts", import.meta.url).pathname,
      name: "scwrap-gym",
      workersDev: false,
    });

    if (Option.isSome(testZone)) {
      const zone = Cloudflare.Zone.Zone.lookup({ name: testZone.value });
      const rules = edgeRules(hurdles, { botManagement, host });

      yield* Cloudflare.Ruleset.Ruleset("Firewall", {
        phase: "http_request_firewall_custom",
        rules: rules.firewall,
        zone,
      });

      yield* Cloudflare.Ruleset.Ruleset("RateLimit", {
        phase: "http_ratelimit",
        rules: rules.rateLimit,
        zone,
      });
    }

    return { url: site.url };
  })
);
