import { Deployment } from "@scwrap/deploy";
import { apifyProxy } from "@scwrap/platform-apify";
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { EgressProbe, EgressProbeLive } from "../probes.ts";

export default Deployment.worker({
  implementation: EgressProbeLive,
  module: import.meta.url,
  scraper: EgressProbe,
  services: Layer.mergeAll(FetchHttpClient.layer, apifyProxy()),
});
