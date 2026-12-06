// @effect-diagnostics asyncFunction:off -- The fake front desk stands in for the instance's Promise-based RPC stub.
import { describe, expect, it } from "@effect/vitest";
import { InstanceCredentials } from "@scwrap/domain";
import type { InstanceCredentialsService } from "@scwrap/domain";
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  Firecrawl,
  firecrawlCloud,
  firecrawlSelfHosted,
} from "../src/index.js";

interface Sent {
  readonly provider: string;
  readonly method: string;
  readonly url: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

const page = (statusCode: number) =>
  Response.json({
    data: {
      markdown: "# Scwrap",
      metadata: {
        sourceURL: "https://scwrap.dev/",
        statusCode,
        title: "Scwrap",
        url: "https://scwrap.dev/",
      },
    },
    success: true,
  });

const unexpected = async () =>
  await Promise.reject(new Error("Unexpected front desk call"));

const frontDesk = (answer: (sent: Sent) => Response) => {
  const sent: Sent[] = [];

  const service: InstanceCredentialsService = {
    aiFetch: unexpected,
    browserOpen: unexpected,
    firecrawlFetch: async (provider, request) => {
      const call = {
        authorization: request.headers.get("authorization"),
        body: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(
          await request.text()
        ),
        method: request.method,
        provider,
        url: request.url,
      };

      sent.push(call);

      return answer(call);
    },
    proxyFetch: unexpected,
  };

  return { sent, service };
};

const noDirectHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() =>
    Effect.die("Firecrawl must be reached through the front desk")
  )
);

const throughDesk =
  (provider: typeof firecrawlCloud, desk: ReturnType<typeof frontDesk>) =>
  <A, E>(effect: Effect.Effect<A, E, Firecrawl>) =>
    effect.pipe(
      Effect.provide(provider.pipe(Layer.provide(noDirectHttp))),
      Effect.provideService(InstanceCredentials, Option.some(desk.service))
    );

describe("Firecrawl inside an instance", () => {
  it.effect(
    "sends scrape and map to the front desk under the provider's own name, with no credential of its own",
    () =>
      Effect.gen(function* sends() {
        const desk = frontDesk(({ url }) =>
          url.endsWith("/v2/map")
            ? Response.json({
                links: [{ title: "Docs", url: "https://scwrap.dev/docs" }],
                success: true,
              })
            : page(200)
        );

        const scraped = yield* Firecrawl.scrape("https://scwrap.dev/", {
          location: "DE",
          waitFor: "2 seconds",
        }).pipe(throughDesk(firecrawlCloud, desk));

        const mapped = yield* Firecrawl.map("https://scwrap.dev/", {
          limit: 5,
        }).pipe(throughDesk(firecrawlSelfHosted, desk));

        expect(scraped).toMatchObject({
          markdown: "# Scwrap",
          status: 200,
          title: "Scwrap",
          url: "https://scwrap.dev/",
        });
        expect(mapped).toEqual([
          {
            description: undefined,
            title: "Docs",
            url: "https://scwrap.dev/docs",
          },
        ]);
        expect(desk.sent).toEqual([
          {
            authorization: null,
            body: {
              formats: ["markdown"],
              location: { country: "DE" },
              maxAge: 0,
              url: "https://scwrap.dev/",
              waitFor: 2000,
            },
            method: "POST",
            provider: "cloud",
            url: "https://firecrawl.front-desk/v2/scrape",
          },
          {
            authorization: null,
            body: { limit: 5, url: "https://scwrap.dev/" },
            method: "POST",
            provider: "self-hosted",
            url: "https://firecrawl.front-desk/v2/map",
          },
        ]);
      })
  );

  it.effect(
    "tells a spent quota and a rejected key from a site that refused the page, and an unexpected answer from both",
    () =>
      Effect.gen(function* failures() {
        const failure = (answer: Response) =>
          Firecrawl.scrape("https://scwrap.dev/").pipe(
            throughDesk(
              firecrawlCloud,
              frontDesk(() => answer.clone())
            ),
            Effect.flip,
            Effect.map((error) => error._tag)
          );

        expect([
          yield* failure(
            Response.json(
              { error: "Insufficient credits", success: false },
              { status: 402 }
            )
          ),
          yield* failure(
            Response.json({ error: "Unauthorized" }, { status: 401 })
          ),
          yield* failure(Response.json({}, { status: 429 })),
          yield* failure(page(403)),
          yield* failure(page(503)),
          yield* failure(Response.json({ success: true })),
        ]).toEqual([
          "QuotaExhausted",
          "UpstreamDown",
          "RateLimited",
          "Blocked",
          "UpstreamDown",
          "SchemaDrift",
        ]);
      })
  );
});

describe("Firecrawl outside an instance", () => {
  it.effect(
    "calls the configured self-hosted server directly with its token, and fails as UpstreamDown when Firecrawl Cloud has no key",
    () =>
      Effect.gen(function* direct() {
        const sent: { url: string; authorization: string | undefined }[] = [];

        const http = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              sent.push({
                authorization: request.headers.authorization,
                url: request.url,
              });

              return HttpClientResponse.fromWeb(request, page(200));
            })
          )
        );

        const scraped = yield* Firecrawl.scrape("https://scwrap.dev/").pipe(
          Effect.provide(firecrawlSelfHosted.pipe(Layer.provide(http))),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              FIRECRAWL_SELF_HOSTED_TOKEN: "local-token",
              FIRECRAWL_SELF_HOSTED_URL: "http://localhost:3002/",
            })
          )
        );

        const missing = yield* Firecrawl.scrape("https://scwrap.dev/").pipe(
          Effect.provide(firecrawlCloud.pipe(Layer.provide(http))),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({})
          ),
          Effect.flip
        );

        expect(scraped.status).toBe(200);
        expect(sent).toEqual([
          {
            authorization: "Bearer local-token",
            url: "http://localhost:3002/v2/scrape",
          },
        ]);
        expect([missing._tag, missing.reason]).toEqual([
          "UpstreamDown",
          "Firecrawl Cloud is not configured: set FIRECRAWL_API_KEY",
        ]);
      })
  );
});
