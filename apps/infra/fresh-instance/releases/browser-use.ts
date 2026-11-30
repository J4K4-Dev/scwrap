import { browserUseWith } from "@scwrap/browser/browser-use";
import { Deployment } from "@scwrap/deploy";

import { BrowserUseProbe, BrowserUseProbeLive } from "../probes.ts";

export default Deployment.worker({
  implementation: BrowserUseProbeLive,
  module: import.meta.url,
  scraper: BrowserUseProbe,
  services: browserUseWith({ timeoutMinutes: 2 }),
});
