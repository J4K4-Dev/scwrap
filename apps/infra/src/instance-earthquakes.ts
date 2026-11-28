import { Deployment } from "@scwrap/deploy";
import { Earthquakes, UsgsFeedLive } from "@scwrap/earthquakes";
import { FetchHttpClient } from "effect/http";

export default Deployment.worker({
  implementation: UsgsFeedLive,
  module: import.meta.url,
  scraper: Earthquakes,
  services: FetchHttpClient.layer,
});
