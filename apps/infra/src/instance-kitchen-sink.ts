import { AiGateway, CloudflareDecisionModel } from "@scwrap/ai-cloudflare";
import { browserRun } from "@scwrap/browser/browser-run";
import { browserUseWith } from "@scwrap/browser/browser-use";
import { Deployment } from "@scwrap/deploy";
import { firecrawlCloud } from "@scwrap/firecrawl";
import { KitchenSink, KitchenSinkLive } from "@scwrap/kitchen-sink";
import { apifyProxy } from "@scwrap/platform-apify";
import { Config, Layer } from "effect";
import { FetchHttpClient } from "effect/http";

const clef = CloudflareDecisionModel.layer({ model: "clef" }).pipe(
  Layer.provide(
    AiGateway.layerConfig({
      gatewayId: Config.NonEmptyString("SCWRAP_CAPTCHA_GATEWAY_ID"),
    })
  ),
  Layer.provide(FetchHttpClient.layer)
);

export default Deployment.worker({
  implementation: KitchenSinkLive({
    browserRun,
    browserUse: browserUseWith({ timeoutMinutes: 2 }),
    decisionModel: clef,
    firecrawl: firecrawlCloud,
  }),
  module: import.meta.url,
  scraper: KitchenSink,
  services: Layer.mergeAll(FetchHttpClient.layer, apifyProxy),
});
