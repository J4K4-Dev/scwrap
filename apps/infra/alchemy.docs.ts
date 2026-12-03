import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";

export default Alchemy.Stack(
  "ScwrapDocs",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* docs() {
    if ((yield* Stage) !== "production") {
      return yield* Effect.die(
        "The docs site has one stage, production, which serves scwrap.dev."
      );
    }

    const site = yield* Cloudflare.Worker("Site", {
      assets: {
        directory: new URL("../docs/.vitepress/dist", import.meta.url).pathname,
        notFoundHandling: "404-page",
      },
      domain: "scwrap.dev",
      name: "scwrap-docs",
      workersDev: false,
    });

    return { url: site.url };
  })
);
