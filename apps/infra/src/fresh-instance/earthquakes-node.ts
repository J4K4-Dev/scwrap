import { Deployment } from "@scwrap/deploy";
import { Earthquakes } from "@scwrap/earthquakes/schema";

export default Deployment.node({
  module: import.meta.url,
  runner: import("./earthquakes-runner.ts"),
  scraper: Earthquakes,
});
