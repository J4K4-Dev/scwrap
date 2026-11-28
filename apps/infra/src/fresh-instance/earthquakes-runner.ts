import { Deployment } from "@scwrap/deploy";
import { Earthquakes, UsgsFeedLive } from "@scwrap/earthquakes";
import { FetchHttpClient } from "effect/http";

export default Deployment.runner({
  implementation: UsgsFeedLive,
  scraper: Earthquakes,
  services: FetchHttpClient.layer,
});
