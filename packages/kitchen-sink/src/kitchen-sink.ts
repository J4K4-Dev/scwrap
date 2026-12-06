import {
  makeTemplateTextSolver,
  trainGlyphModel,
  upscaleCaptcha,
} from "@scwrap/captcha-templates";
import {
  Browser,
  Download,
  navigate,
  ProxiedHttpClient,
  Scraper,
  TextCaptcha,
  TextCaptchaSolver,
} from "@scwrap/domain";
import { Firecrawl } from "@scwrap/firecrawl";
import {
  Cause,
  Config,
  Duration,
  Effect,
  Exit,
  Predicate,
  Schema,
  Stream,
} from "effect";
import type { Layer } from "effect";
import type { DecisionModel } from "effect/ai";
import { HttpClient } from "effect/http";

import { CheckName, KitchenSink } from "./definition.js";
import type { CheckNameType, CheckReportType } from "./definition.js";
import { sampleCaptcha } from "./sample-captcha.js";

const ipEcho = "https://api.ipify.org/?format=json";

const browserPage = "https://scwrap.dev/";

const checkTimeout = "90 seconds";

class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", {
  reason: Schema.String,
}) {}

export interface KitchenSinkProviders<
  BrowserRunError,
  BrowserUseError,
  AiError,
  BrowserRunNeeds = never,
  BrowserUseNeeds = never,
  AiNeeds = never,
  FirecrawlNeeds = never,
> {
  readonly browserRun: Layer.Layer<
    Browser<never>,
    BrowserRunError,
    BrowserRunNeeds
  >;
  readonly browserUse: Layer.Layer<
    Browser<never>,
    BrowserUseError,
    BrowserUseNeeds
  >;
  readonly decisionModel: Layer.Layer<
    DecisionModel.DecisionModel,
    AiError,
    AiNeeds
  >;
  readonly firecrawl: Layer.Layer<Firecrawl, never, FirecrawlNeeds>;
}

const capabilities: Record<CheckNameType, string> = {
  "browser-run": "Browser through browserRun (browser-run connection)",
  "browser-use": "Browser through browserUse (browser-use connection)",
  "captcha-templates": "TextCaptchaSolver from @scwrap/captcha-templates",
  firecrawl: "Firecrawl through firecrawl (firecrawl connection)",
  http: "HttpClient, fetching directly",
  proxy: "ProxiedHttpClient through apifyProxy (apify-proxy connection)",
  settings: "The Scraper's settings and SCWRAP_RUN_ID",
  "workers-ai": "DecisionModel Clef through AiGateway (workers-ai connection)",
};

const echoedIp = Download.json(
  ipEcho,
  Schema.Struct({ ip: Schema.NonEmptyString })
).pipe(Effect.map(({ ip }) => ip));

const settings = Config.all([
  Config.NonEmptyString("SCWRAP_RUN_ID"),
  Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID"),
  Config.NonEmptyString("SCWRAP_CAPTCHA_GATEWAY_ID"),
]).pipe(
  Effect.as(
    "SCWRAP_RUN_ID, CLOUDFLARE_ACCOUNT_ID and SCWRAP_CAPTCHA_GATEWAY_ID are set"
  )
);

const http = echoedIp.pipe(Effect.map((ip) => `direct egress from ${ip}`));

const proxy = Effect.gen(function* proxy() {
  const direct = yield* echoedIp;

  const proxied = yield* echoedIp.pipe(
    Effect.provideServiceEffect(
      HttpClient.HttpClient,
      ProxiedHttpClient.route({})
    ),
    Effect.scoped
  );

  return direct === proxied
    ? yield* new CheckFailed({
        reason: `the proxied request left from the direct address ${direct}`,
      })
    : `egress from ${proxied} instead of ${direct}`;
});

const captchaOf = (image: Uint8Array) =>
  new TextCaptcha({
    image,
    length: sampleCaptcha.answer.length,
    mediaType: "image/jpeg",
  });

const captchaTemplates = Effect.gen(function* captchaTemplates() {
  const jpeg = yield* sampleCaptcha.jpeg;

  const solver = makeTemplateTextSolver(
    trainGlyphModel(sampleCaptcha.settings, [
      { answer: sampleCaptcha.answer, jpeg },
    ])
  );

  const reading = yield* solver.read(captchaOf(jpeg));

  return reading.text === sampleCaptcha.answer
    ? `read ${reading.text} at confidence ${reading.confidence.toFixed(2)}`
    : yield* new CheckFailed({
        reason: `read ${reading.text} instead of ${sampleCaptcha.answer}`,
      });
});

const workersAi = Effect.gen(function* workersAi() {
  const jpeg = yield* sampleCaptcha.jpeg;

  const solver = yield* TextCaptchaSolver.fromDecisionModel({
    prepare: upscaleCaptcha(4),
    solver: "clef",
  });

  const reading = yield* solver.read(captchaOf(jpeg));

  const verdict =
    reading.text === sampleCaptcha.answer
      ? "correctly"
      : `instead of ${sampleCaptcha.answer}`;

  return `Clef read ${reading.text} ${verdict} at confidence ${reading.confidence.toFixed(2)}`;
});

const pageTitle = Effect.scoped(
  Effect.gen(function* pageTitle() {
    const page = yield* Browser.open();
    const status = yield* navigate(page, browserPage, "scwrap.dev");
    const title = yield* page.evaluate(() => document.title);

    return `${browserPage} answered ${status} with the title "${title}"`;
  })
);

const firecrawlPage = Firecrawl.scrape(browserPage).pipe(
  Effect.map(
    ({ markdown, status, title }) =>
      `${browserPage} answered ${status} with the title "${title ?? ""}" and ${markdown?.length ?? 0} characters of Markdown`
  )
);

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);

  const tag =
    Predicate.hasProperty(error, "_tag") && Predicate.isString(error._tag)
      ? `${error._tag}: `
      : "";

  if (
    Predicate.hasProperty(error, "reason") &&
    Predicate.isString(error.reason)
  ) {
    return `${tag}${error.reason}`;
  }

  return `${tag}${error instanceof Error ? error.message : String(error)}`;
};

const report = <E, R>(check: CheckNameType, run: Effect.Effect<string, E, R>) =>
  run.pipe(
    Effect.timeout(checkTimeout),
    Effect.exit,
    Effect.timed,
    Effect.map(([duration, exit]): CheckReportType => ({
      capability: capabilities[check],
      check,
      durationMs: Math.round(Duration.toMillis(duration)),
      ...(Exit.isSuccess(exit)
        ? { detail: exit.value, status: "passed" }
        : { detail: describe(exit.cause).slice(0, 500), status: "failed" }),
    })),
    Effect.tap(({ status }) =>
      Effect.annotateCurrentSpan("kitchen_sink.status", status)
    ),
    Effect.withSpan(`KitchenSink.${check}`)
  );

const skipped = (check: CheckNameType): CheckReportType => ({
  capability: capabilities[check],
  check,
  detail: "not requested",
  durationMs: 0,
  status: "skipped",
});

export const KitchenSinkLive = <
  BrowserRunError,
  BrowserUseError,
  AiError,
  BrowserRunNeeds,
  BrowserUseNeeds,
  AiNeeds,
  FirecrawlNeeds,
>(
  providers: KitchenSinkProviders<
    BrowserRunError,
    BrowserUseError,
    AiError,
    BrowserRunNeeds,
    BrowserUseNeeds,
    AiNeeds,
    FirecrawlNeeds
  >
) => {
  const checks = {
    "browser-run": report(
      "browser-run",
      pageTitle.pipe(Effect.provide(providers.browserRun))
    ),
    "browser-use": report(
      "browser-use",
      pageTitle.pipe(Effect.provide(providers.browserUse))
    ),
    "captcha-templates": report("captcha-templates", captchaTemplates),
    firecrawl: report(
      "firecrawl",
      firecrawlPage.pipe(Effect.provide(providers.firecrawl))
    ),
    http: report("http", http),
    proxy: report("proxy", proxy),
    settings: report("settings", settings),
    "workers-ai": report(
      "workers-ai",
      workersAi.pipe(Effect.provide(providers.decisionModel))
    ),
  };

  return Scraper.layer(KitchenSink, (input) =>
    Stream.fromIterable(CheckName.literals).pipe(
      Stream.mapEffect(
        (
          check
        ): Effect.Effect<
          CheckReportType,
          never,
          Effect.Services<(typeof checks)[CheckNameType]>
        > =>
          input.checks.includes(check)
            ? checks[check]
            : Effect.succeed(skipped(check))
      )
    )
  );
};
