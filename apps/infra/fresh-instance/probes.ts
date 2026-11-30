import {
  Blocked,
  Browser,
  BrowserError,
  Download,
  ProxiedHttpClient,
  RateLimited,
  RunTimeout,
  SchemaDrift,
  Scraper,
  TextCaptcha,
  TextCaptchaSolver,
  UpstreamDown,
} from "@scwrap/domain";
import { Effect, Schema, Stream } from "effect";
import { Base64 } from "effect/encoding";
import { HttpClient } from "effect/http";

const SiteErrors = Schema.Union([
  Blocked,
  RateLimited,
  RunTimeout,
  SchemaDrift,
  UpstreamDown,
]);

const ipEcho = "https://api.ipify.org/?format=json";

const EchoedIp = Schema.Struct({ ip: Schema.NonEmptyString });

export const EgressProbe = Scraper.make("fresh-egress", {
  error: SiteErrors,
  input: Schema.Struct({}),
  output: Schema.Struct({
    ip: Schema.NonEmptyString,
    via: Schema.Literals(["direct", "apify-proxy"]),
  }),
});

const echoedIp = Download.json(ipEcho, EchoedIp);

export const EgressProbeLive = Scraper.layer(EgressProbe, () =>
  Effect.gen(function* egress() {
    const direct = yield* echoedIp;

    const proxied = yield* echoedIp.pipe(
      Effect.provideServiceEffect(
        HttpClient.HttpClient,
        ProxiedHttpClient.route({})
      ),
      Effect.scoped
    );

    return [
      { ip: direct.ip, via: "direct" as const },
      { ip: proxied.ip, via: "apify-proxy" as const },
    ];
  })
);

export const ThroughputProbe = Scraper.make("fresh-throughput", {
  error: SiteErrors,
  input: Schema.Struct({
    concurrency: Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 1 })),
    fetchEvery: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    fetchUrl: Schema.String.check(Schema.isPattern(/^https:\/\//u)),
    items: Schema.Int.check(
      Schema.isBetween({ maximum: 2_000_000, minimum: 1 })
    ),
    via: Schema.Literals(["direct", "apify-proxy"]),
  }),
  output: Schema.Struct({
    bytes: Schema.NullOr(Schema.Int),
    n: Schema.Int,
  }),
});

export const ThroughputProbeLive = Scraper.layer(
  ThroughputProbe,
  ({ concurrency, fetchEvery, fetchUrl, items, via }) =>
    Stream.unwrap(
      Effect.gen(function* throughput() {
        const client =
          via === "direct"
            ? yield* HttpClient.HttpClient
            : yield* ProxiedHttpClient.route({});

        const fetched = Download.bytes(fetchUrl).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.map((body) => body.byteLength)
        );

        return Stream.range(1, items).pipe(
          Stream.mapEffect(
            (n) =>
              Effect.gen(function* item() {
                const bytes =
                  fetchEvery > 0 && n % fetchEvery === 0
                    ? yield* fetched
                    : null;

                return { bytes, n };
              }),
            { concurrency }
          )
        );
      })
    )
);

const PageTitle = {
  error: Schema.Union([BrowserError, RunTimeout]),
  input: Schema.Struct({ url: Schema.String }),
  output: Schema.Struct({ status: Schema.Int, title: Schema.String }),
};

export const BrowserRunProbe = Scraper.make("fresh-browser-run", PageTitle);

export const BrowserUseProbe = Scraper.make("fresh-browser-use", PageTitle);

const pageTitle = ({ url }: { readonly url: string }) =>
  Effect.scoped(
    Effect.gen(function* title() {
      const page = yield* Browser.open();
      const status = yield* page.goto(url);

      return [{ status, title: yield* page.evaluate(() => document.title) }];
    })
  );

export const BrowserRunProbeLive = Scraper.layer(BrowserRunProbe, pageTitle);

export const BrowserUseProbeLive = Scraper.layer(BrowserUseProbe, pageTitle);

export const CaptchaProbe = Scraper.make("fresh-captcha", {
  error: Schema.Union([SchemaDrift, RunTimeout]),
  input: Schema.Struct({
    jpegBase64: Schema.String,
    length: Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 1 })),
  }),
  output: Schema.Struct({
    confidence: Schema.Finite,
    solver: Schema.String,
    text: Schema.String,
  }),
});

export const CaptchaProbeLive = Scraper.layer(
  CaptchaProbe,
  ({ jpegBase64, length }) =>
    Effect.gen(function* captcha() {
      const image = yield* Effect.fromResult(Base64.decode(jpegBase64)).pipe(
        Effect.mapError(
          () =>
            new SchemaDrift({ reason: "jpegBase64 is not Base64", sample: "" })
        )
      );

      const reading = yield* TextCaptchaSolver.use((solver) =>
        solver.read(new TextCaptcha({ image, length, mediaType: "image/jpeg" }))
      ).pipe(
        Effect.mapError(
          (failure) =>
            new SchemaDrift({ reason: failure.reason, sample: failure.solver })
        )
      );

      return [
        {
          confidence: reading.confidence,
          solver: reading.solver,
          text: reading.text,
        },
      ];
    })
);
