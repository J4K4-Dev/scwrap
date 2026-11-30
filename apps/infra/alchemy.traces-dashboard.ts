import * as Alchemy from "alchemy";
import * as Axiom from "alchemy/Axiom";
import * as Cloudflare from "alchemy/Cloudflare";
import { Stage } from "alchemy/Stage";
import { Config, Effect, Layer, Schema } from "effect";

import { runsDashboard } from "./src/traces-dashboard.js";

export default Alchemy.Stack(
  "ScwrapTracesDashboard",
  {
    providers: Layer.mergeAll(
      Cloudflare.providers(),
      // @effect-diagnostics-next-line layerMergeAllWithDependencies:off -- Axiom.providers() brings its own HTTP client for Axiom's API; the Cloudflare providers keep taking HttpClient from the Alchemy CLI.
      Axiom.providers()
    ),
    state: Cloudflare.state(),
  },
  Effect.gen(function* tracesDashboard() {
    const stage = yield* Stage;

    const dataset = yield* Config.schema(
      Schema.String.check(Schema.isPattern(/^[\w.-]+$/u)),
      "SCWRAP_TRACES_AXIOM_DATASET"
    ).pipe(Config.withDefault(`scwrap-traces-${stage}`));

    const dashboard = yield* Axiom.Dashboard(
      "RunsDashboard",
      runsDashboard(dataset, stage)
    );

    return { dashboardUid: dashboard.uid, dataset };
  })
);
