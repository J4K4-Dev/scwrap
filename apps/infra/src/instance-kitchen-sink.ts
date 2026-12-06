import { AiGateway, CloudflareDecisionModel } from "@scwrap/ai-cloudflare";
import { browserRun } from "@scwrap/browser/browser-run";
import { browserUse } from "@scwrap/browser/browser-use";
import { Deployment } from "@scwrap/deploy";
import { firecrawl } from "@scwrap/firecrawl";
import { KitchenSink, KitchenSinkLive } from "@scwrap/kitchen-sink";
import { apifyProxy } from "@scwrap/platform-apify";
import { Config, Layer } from "effect";
import { FetchHttpClient } from "effect/http";

const clef = CloudflareDecisionModel.layer({ model: "clef" }).pipe(
  Layer.provide(
    AiGateway.layerConfig({
      gatewayId: Config.NonEmptyString("SCWRAP_CAPTCHA_GATEWAY_ID"),
    })
  )
);

export default Deployment.worker({
  implementation: KitchenSinkLive({
    browserRun: browserRun(),
    browserUse: browserUse({ timeoutMinutes: 2 }),
    decisionModel: clef,
    firecrawl: firecrawl(),
  }),
  module: import.meta.url,
  scraper: KitchenSink,
  services: Layer.mergeAll(FetchHttpClient.layer, apifyProxy()),
});
