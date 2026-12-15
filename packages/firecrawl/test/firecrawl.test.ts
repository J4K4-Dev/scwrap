// @effect-diagnostics asyncFunction:off -- The fake front desk stands in for the instance's Promise-based RPC stub.
import { describe, expect, it } from "@effect/vitest";
import { Connection, Scrape } from "@scwrap/domain";
import type { InstanceCredentialsService } from "@scwrap/domain";
import { ConfigProvider, Effect, Fiber, Latch, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";

import { Firecrawl, firecrawl, firecrawlExtraction } from "../src/index.js";

interface Sent {
  readonly connection: string;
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
    firecrawlFetch: async (connection, request) => {
      const call = {
        authorization: request.headers.get("authorization"),
        body: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(
          await request.text()
        ),
        connection,
        method: request.method,
        url: request.url,
      };

      sent.push(call);

      return answer(call);
    },
    managedFetch: unexpected,
    proxyFetch: unexpected,
  };

  return { sent, service };
};

const throughDesk =
  (connection: string | undefined, desk: ReturnType<typeof frontDesk>) =>
  <A, E>(effect: Effect.Effect<A, E, Firecrawl>) =>
    effect.pipe(
      Effect.provide(
        (connection === undefined
          ? firecrawl()
          : firecrawl({ connection })
        ).pipe(Layer.provide(Connection.frontDesk(desk.service)))
      )
    );

describe("Scrape.extract through Firecrawl", () => {
  const url = "https://example.org/product";
  const product = Schema.Struct({ price: Schema.FiniteFromString });
  const metadata = { statusCode: 200 };

  it.effect(
    "uses the named connection and decodes the object with the caller's schema",
    () =>
      Effect.gen(function* extract() {
        const prompt = "Return the price as text";

        const jsonSchema = {
          properties: { price: { type: "string" } },
          type: "object",
        };

        for (const [options, format] of [
          [{ prompt }, { prompt }],
          [{ jsonSchema }, { schema: jsonSchema }],
        ] as const) {
          const desk = frontDesk(() =>
            Response.json({
              data: { json: { other: true, price: "42" }, metadata },
            })
          );

          const record = yield* Scrape.extract(url, product).pipe(
            Effect.provide(
              firecrawlExtraction({ ...options, connection: "shop" }).pipe(
                Layer.provide(Connection.frontDesk(desk.service))
              )
            )
          );

          expect(record).toStrictEqual({ price: 42 });
          expect(desk.sent).toEqual([
            {
              authorization: null,
              body: { formats: [{ type: "json", ...format }], maxAge: 0, url },
              connection: "shop",
              method: "POST",
              url: "https://firecrawl.connection/v2/scrape",
            },
          ]);
        }
      })
  );

  it.effect(
    "distinguishes target and API failures from missing, malformed or mismatched JSON",
    () =>
      Effect.gen(function* refused() {
        for (const [response, tag] of [
          [new Response("{"), "SchemaDrift"],
          [Response.json({ data: { metadata } }), "SchemaDrift"],
          [Response.json({ data: { json: [], metadata } }), "SchemaDrift"],
          [
            Response.json({ data: { json: { price: "unknown" }, metadata } }),
            "SchemaDrift",
          ],
          [
            Response.json({ data: { metadata: { statusCode: 403 } } }),
            "Blocked",
          ],
          [new Response(null, { status: 402 }), "QuotaExhausted"],
          [new Response(null, { status: 503 }), "UpstreamDown"],
        ] as const) {
          const desk = frontDesk(() => response);

          const error = yield* Scrape.extract(url, product).pipe(
            Effect.provide(
              firecrawlExtraction({ prompt: "price" }).pipe(
                Layer.provide(Connection.frontDesk(desk.service))
              )
            ),
            Effect.flip
          );

          expect(error._tag).toBe(tag);
          expect(desk.sent).toHaveLength(1);
        }
      })
  );
});

describe("Firecrawl through a connection", () => {
  it.effect(
    "sends scrape and map to the named connection, with no credential of its own",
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
        }).pipe(throughDesk(undefined, desk));

        const mapped = yield* Firecrawl.map("https://scwrap.dev/", {
          limit: 5,
        }).pipe(throughDesk("self-hosted", desk));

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
            connection: "default",
            method: "POST",
            url: "https://firecrawl.connection/v2/scrape",
          },
          {
            authorization: null,
            body: { limit: 5, url: "https://scwrap.dev/" },
            connection: "self-hosted",
            method: "POST",
            url: "https://firecrawl.connection/v2/map",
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
              undefined,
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

describe("Firecrawl whose answer stalls", () => {
  it.effect(
    "fails as UpstreamDown when Firecrawl sends its headers and then no body within 2 minutes, without asking again",
    () =>
      Effect.gen(function* stalled() {
        const reading = Latch.makeUnsafe(false);

        const desk = frontDesk(
          () =>
            new Response(
              new ReadableStream(
                {
                  pull: () => {
                    reading.openUnsafe();
                  },
                },
                { highWaterMark: 0 }
              )
            )
        );

        const fiber = yield* Firecrawl.scrape("https://scwrap.dev/").pipe(
          throughDesk(undefined, desk),
          Effect.flip,
          Effect.forkChild
        );

        yield* reading.await;
        yield* TestClock.adjust("2 minutes");

        const error = yield* Fiber.join(fiber);

        expect(error._tag).toBe("UpstreamDown");
        expect(error.reason).toContain("within 2 minutes");
        expect(desk.sent).toHaveLength(1);
      })
  );
});

describe("Firecrawl with Connection.local", () => {
  it.effect(
    "calls the self-hosted server in FIRECRAWL_URL directly with FIRECRAWL_API_KEY, and fails as UpstreamDown naming the keys when neither is set",
    () =>
      Effect.gen(function* direct() {
        const sent: { url: string; authorization: string | null }[] = [];

        const scrape = (settings: Readonly<Record<string, string>>) =>
          Firecrawl.scrape("https://scwrap.dev/").pipe(
            Effect.provide(firecrawl().pipe(Layer.provide(Connection.local))),
            Effect.provideService(
              FetchHttpClient.Fetch,
              async (input, init) => {
                sent.push({
                  authorization: new Headers(init?.headers).get(
                    "authorization"
                  ),
                  url: input instanceof Request ? input.url : input.toString(),
                });

                return await Promise.resolve(page(200));
              }
            ),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown(settings)
            )
          );

        const scraped = yield* scrape({
          FIRECRAWL_API_KEY: "local-token",
          FIRECRAWL_URL: "http://localhost:3002/",
        });

        const retrying = yield* Effect.forkChild(Effect.flip(scrape({})));

        yield* TestClock.adjust("3 seconds");

        const missing = yield* Fiber.join(retrying);

        expect(scraped.status).toBe(200);
        expect(sent).toEqual([
          {
            authorization: "Bearer local-token",
            url: "http://localhost:3002/v2/scrape",
          },
        ]);
        expect(missing._tag).toBe("UpstreamDown");
        expect(missing.reason).toContain("FIRECRAWL_API_KEY");
      })
  );
});
