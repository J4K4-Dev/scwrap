import { browserRun } from "@scwrap/browser/browser-run";
import { Deployment } from "@scwrap/deploy";

import { BrowserRunProbe, BrowserRunProbeLive } from "../probes.ts";

export default Deployment.worker({
  implementation: BrowserRunProbeLive,
  module: import.meta.url,
  scraper: BrowserRunProbe,
  services: browserRun(),
});
