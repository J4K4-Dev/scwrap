import { UpstreamDown } from "@scwrap/domain";
import { Config, Effect } from "effect";

import { firecrawlProvider } from "./firecrawl.js";

const notConfigured = () =>
  new UpstreamDown({
    reason:
      "Self-hosted Firecrawl is not configured: set FIRECRAWL_SELF_HOSTED_URL",
  });

export const firecrawlSelfHosted = firecrawlProvider("self-hosted", () =>
  Config.all({
    token: Config.option(Config.Redacted("FIRECRAWL_SELF_HOSTED_TOKEN")),
    url: Config.URL("FIRECRAWL_SELF_HOSTED_URL").pipe(
      Config.map((url) => url.href.replace(/\/+$/u, ""))
    ),
  }).pipe(Effect.mapError(notConfigured))
);
