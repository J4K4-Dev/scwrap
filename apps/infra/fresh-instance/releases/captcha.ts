import { CloudflareDecisionModel } from "@effect/ai-cloudflare";
import { AiGateway } from "@scwrap/ai-cloudflare";
import { glyphModelSolver, upscaleCaptcha } from "@scwrap/captcha-templates";
import { Deployment } from "@scwrap/deploy";
import { firstConfident, TextCaptchaSolver } from "@scwrap/domain";
import { Config, Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { CaptchaProbe, CaptchaProbeLive } from "../probes.ts";

const Clef = CloudflareDecisionModel.layer({ model: "clef" }).pipe(
  Layer.provide(
    AiGateway.layerConfig({
      gatewayId: Config.NonEmptyString("SCWRAP_CAPTCHA_GATEWAY_ID"),
    })
  ),
  Layer.provide(FetchHttpClient.layer)
);

const solver = Layer.effect(
  TextCaptchaSolver,
  Effect.gen(function* solvers() {
    const templates = yield* glyphModelSolver({
      darkLuminance: 130,
      distinctLetters: true,
      glyphs: 4,
      height: 50,
      minimumComponent: 25,
      openingSize: 3,
      prototypes: {},
      width: 180,
    });

    const clef = yield* TextCaptchaSolver.fromDecisionModel({
      prepare: upscaleCaptcha(4),
      solver: "clef",
    });

    return firstConfident([
      { minimumConfidence: 0.9, solver: templates },
      { minimumConfidence: 0, solver: clef },
    ]);
  })
).pipe(Layer.provide(Clef));

export default Deployment.worker({
  implementation: CaptchaProbeLive,
  module: import.meta.url,
  scraper: CaptchaProbe,
  services: solver,
});
