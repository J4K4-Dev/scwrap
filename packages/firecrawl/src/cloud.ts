import { UpstreamDown } from "@scwrap/domain";
import { Config, Effect, Option } from "effect";

import { firecrawlProvider } from "./firecrawl.js";
import type { Direct } from "./firecrawl.js";

const notConfigured = () =>
  new UpstreamDown({
    reason: "Firecrawl Cloud is not configured: set FIRECRAWL_API_KEY",
  });

export const firecrawlCloud = firecrawlProvider("cloud", () =>
  Config.Redacted("FIRECRAWL_API_KEY").pipe(
    Effect.map((token): Direct => ({
      token: Option.some(token),
      url: "https://api.firecrawl.dev",
    })),
    Effect.mapError(notConfigured)
  )
);
