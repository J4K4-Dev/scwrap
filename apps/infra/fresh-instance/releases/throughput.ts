import { Deployment } from "@scwrap/deploy";
import { apifyProxy } from "@scwrap/platform-apify";
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { ThroughputProbe, ThroughputProbeLive } from "../probes.ts";

export default Deployment.worker({
  implementation: ThroughputProbeLive,
  maxRunDuration: 14 * 60 * 1000,
  module: import.meta.url,
  scraper: ThroughputProbe,
  services: Layer.mergeAll(FetchHttpClient.layer, apifyProxy()),
});
