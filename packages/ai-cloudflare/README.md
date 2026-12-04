# Workers AI for AI Capabilities

`@scwrap/ai-cloudflare` connects Effect's AI Capabilities to Cloudflare Workers AI through AI Gateway. Scrapers require Effect's own services, such as `effect/ai`'s `DecisionModel`; this package only supplies the Cloudflare side, so any runtime can use it.

| Export | Provides | Requires |
| --- | --- | --- |
| `AiGateway.layer({ accountId, apiToken, gatewayId })` | `@effect/ai-cloudflare`'s `CloudflareClient`, routed through the named AI Gateway | `HttpClient` |
| `AiGateway.layerConfig({ gatewayId })` | The same, with `CLOUDFLARE_ACCOUNT_ID` from configuration. Inside a Scwrap instance it sends through the front desk with the `ai:workers-ai` grant; elsewhere it reads the redacted `CLOUDFLARE_AI_TOKEN` | `HttpClient` outside an instance |
| `CloudflareDecisionModel` | `@effect/ai-cloudflare`'s module, re-exported: `CloudflareDecisionModel.layer({ model })` provides `effect/ai`'s `DecisionModel` | `CloudflareClient` |

Provide `AiGateway.layer` under a model Layer. Both come from this package, so a Release that imports only `effect` and the Scwrap SDKs can use Clef:

```ts
import { AiGateway, CloudflareDecisionModel } from "@scwrap/ai-cloudflare";
import { Config, Layer } from "effect";

const Clef = CloudflareDecisionModel.layer({ model: "clef" }).pipe(
  Layer.provide(
    AiGateway.layerConfig({
      gatewayId: Config.NonEmptyString("SCWRAP_CAPTCHA_GATEWAY_ID"),
    })
  )
);
```

Requests go to `https://api.cloudflare.com/client/v4/accounts/{account}/ai/run/@cf/cloudflare/{model}` with `Authorization: Bearer` and `cf-aig-gateway-id`. Each request times out after 30 seconds. Timeouts, transport failures, 408 and 5xx answers are retried twice with exponential backoff from 250 ms; other refusals fail at once as `AiError`. The current span gets `cloudflare.aig_log_id` when the gateway returns one.

## Token

Create an account-scoped API token with **Account → Workers AI → Read** and **Account → AI Gateway → Run**. In a deployment it is a runtime secret, never a management token.

## Clef as a captcha fallback

`TextCaptchaSolver.fromDecisionModel` from `@scwrap/domain` reads text captchas with any `DecisionModel`. On one site's 49 server-verified four-letter holdout captchas, upscaled 4× with `upscaleCaptcha`, Clef read 43 (87.8%), where a trained template engine read at least 95%. Combine the two with `firstConfident`, so Clef answers only when the templates fall below their confidence threshold.
