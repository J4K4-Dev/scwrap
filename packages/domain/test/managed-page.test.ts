// @effect-diagnostics asyncFunction:off -- The fixture implements the Promise-based connection boundary.
import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";

import { Connection } from "../src/connection.js";
import { Scrape, scrapeFetch, scrapeRender } from "../src/index.js";
import type {
  AnyConnection,
  ManagedPageError,
  ManagedPageResult,
} from "../src/index.js";

const url = "https://example.org/path?q=ä&other=1";

const finalUrl = "https://example.org/redirect";

const options = { connection: "news" } as const;

const unexpected = async () =>
  await Promise.reject(new Error("Unexpected connection"));

const fixture = <R>(
  provider: Layer.Layer<R, never, AnyConnection>,
  response: Response
) => {
  const sent: { name: string; request: Request; body: unknown }[] = [];

  const desk = Connection.frontDesk({
    aiFetch: unexpected,
    browserOpen: unexpected,
    firecrawlFetch: unexpected,
    managedFetch: async (_, name, request) => {
      const body: unknown =
        request.method === "GET" ? undefined : await request.json();

      sent.push({ body, name, request });

      return response;
    },
    proxyFetch: unexpected,
  });

  const layer = provider.pipe(Layer.provide(desk));

  return { layer, sent };
};

const surfsky = (status: number) =>
  Response.json({
    data: {
      content: "<p>clean</p>",
      final_url: finalUrl,
      screenshot: "iVBORw==",
      status,
      traffic_bytes: 230,
    },
    success: true,
  });

describe("Scrape pages", () => {
  it("requires only the selected operation and leaves other operations unsatisfied", () => {
    const classic = scrapeFetch("oxylabs-scraper").pipe(
      Layer.provide(Connection.local)
    );

    const sky = scrapeRender("surfsky").pipe(Layer.provide(Connection.local));
    const fetched = Scrape.fetch(url).pipe(Effect.provide(classic));
    const rendered = Scrape.render(url).pipe(Effect.provide(sky));
    const missingRender = Scrape.render(url).pipe(Effect.provide(classic));
    const missingFetch = Scrape.fetch(url).pipe(Effect.provide(sky));

    const missingExtract = Scrape.extract(url, Schema.JsonObject).pipe(
      Effect.provide(Layer.merge(classic, sky))
    );

    expectTypeOf<Effect.Services<typeof fetched>>().toEqualTypeOf<never>();
    expectTypeOf<Effect.Services<typeof rendered>>().toEqualTypeOf<never>();
    expectTypeOf<Effect.Services<typeof missingRender>>().toEqualTypeOf<
      Effect.Services<ReturnType<typeof Scrape.render>>
    >();
    expectTypeOf<Effect.Services<typeof missingFetch>>().toEqualTypeOf<
      Effect.Services<ReturnType<typeof Scrape.fetch>>
    >();
    expectTypeOf<Effect.Services<typeof missingExtract>>().toEqualTypeOf<
      typeof Scrape.Extract.Identifier
    >();
    expectTypeOf<"oxylabs-scraper">().not.toExtend<
      Parameters<typeof scrapeRender>[0]
    >();
    expectTypeOf<"surfsky">().not.toExtend<Parameters<typeof scrapeFetch>[0]>();
  });

  it.effect(
    "fetches static Classic HTML once without following redirects",
    () =>
      Effect.gen(function* classic() {
        const { layer, sent } = fixture(
          scrapeFetch("oxylabs-scraper", options),
          Response.json({
            results: [
              {
                content: "<p>ok</p>",
                job_id: "7213505428280329217",
                status_code: 200,
                url,
              },
            ],
          })
        );

        const page = yield* Scrape.fetch(url).pipe(Effect.provide(layer));

        expect(sent.map(({ body }) => body)).toEqual([
          {
            context: [{ key: "follow_redirects", value: false }],
            source: "universal",
            url,
          },
        ]);
        expect(sent[0]?.request.url).toBe(
          "https://realtime.oxylabs.io/v1/queries"
        );
        expect(page).toMatchObject({
          content: "<p>ok</p>",
          requestId: "7213505428280329217",
          targetStatus: 200,
        });
      })
  );

  it.effect("renders in an isolated Surfsky browser and decodes the PNG", () =>
    Effect.gen(function* isolated() {
      const { layer, sent } = fixture(
        scrapeRender("surfsky", options),
        surfsky(201)
      );

      const actions = [{ selector: "#price", type: "wait" }] as const;

      const page = yield* Scrape.render(url, {
        actions,
        screenshot: true,
      }).pipe(Effect.provide(layer));

      expect(sent).toMatchObject([
        {
          body: {
            actions,
            auto_captcha_solve: false,
            formats: ["html", "screenshot"],
            new_browser: true,
            retry: false,
            url,
          },
          name: "news",
          request: { method: "POST", url: "https://surfsky.connection/scrape" },
        },
      ]);
      expect(sent[0]?.request.headers.has("x-cloud-api-token")).toBe(false);
      expect(page).toMatchObject({
        content: "<p>clean</p>",
        providerStatus: 200,
        screenshot: { png: new Uint8Array([137, 80, 78, 71]) },
        targetStatus: 201,
        trafficBytes: 230,
        url: finalUrl,
      });
    })
  );

  it.effect(
    "keeps the ScraperAPI target in one parameter and actions in one ASCII header",
    () =>
      Effect.gen(function* instructions() {
        const { layer, sent } = fixture(
          scrapeRender("scraperapi", options),
          new Response("# Result", {
            headers: { "sa-credit-cost": "10", "sa-screenshot": finalUrl },
          })
        );

        const text = "東京 🦊";

        const page = yield* Scrape.render(url, {
          actions: [
            { selector: "input", text, type: "type" },
            { selector: "button", type: "click" },
            { selector: "article", type: "wait" },
          ],
          format: "markdown",
          screenshot: true,
        }).pipe(Effect.provide(layer));

        const request = sent[0]?.request;
        const target = new URL(request?.url ?? url);

        expect(request?.method).toBe("GET");
        expect(target.origin).toBe("https://api.scraperapi.com");
        expect(Object.fromEntries(target.searchParams)).toEqual({
          output_format: "markdown",
          render: "true",
          screenshot: "true",
          url,
        });
        expect(request?.headers.has("x-sapi-api_key")).toBe(false);

        const header = request?.headers.get("x-sapi-instruction_set") ?? "";

        const actions = yield* Schema.decodeEffect(
          Schema.fromJsonString(Schema.Unknown)
        )(header).pipe(Effect.orDie);

        expect(actions).toEqual([
          {
            selector: { type: "css", value: "input" },
            type: "input",
            value: text,
          },
          { selector: { type: "css", value: "button" }, type: "click" },
          {
            selector: { type: "css", value: "article" },
            type: "wait_for_selector",
          },
        ]);
        expect(page).toMatchObject({
          content: "# Result",
          credits: 10,
          screenshot: { url: finalUrl },
        });
        expect(page.targetStatus).toBeUndefined();
      })
  );

  it.effect("fetches ScraperAPI HTML without enabling rendering", () =>
    Effect.gen(function* plain() {
      const { layer, sent } = fixture(
        scrapeFetch("scraperapi", options),
        new Response("<p>text</p>")
      );

      const page = yield* Scrape.fetch(url).pipe(Effect.provide(layer));

      expect(page.content).toBe("<p>text</p>");
      expect(sent[0]?.request.url).toBe(
        `https://api.scraperapi.com/?${new URLSearchParams({ url }).toString()}`
      );
    })
  );

  it.effect(
    "requests explicit Oxylabs JS modes and keeps provider status separate",
    () =>
      Effect.gen(function* explicit() {
        for (const render of [true, false]) {
          const { layer, sent } = fixture(
            Layer.merge(
              scrapeFetch("oxylabs-web", options),
              scrapeRender("oxylabs-web", options)
            ),
            Response.json({
              metadata: { request_id: "123" },
              results: [
                {
                  html: null,
                  markdown: "# Hi",
                  metadata: { url: finalUrl },
                  screenshot: render ? "iVBORw==" : null,
                },
              ],
              status: 200,
            })
          );

          const page = yield* render
            ? Scrape.render(url, {
                format: "markdown",
                screenshot: true,
              }).pipe(Effect.provide(layer))
            : Scrape.fetch(url, { format: "markdown" }).pipe(
                Effect.provide(layer)
              );

          expect(sent).toMatchObject([
            {
              body: {
                output: render ? ["markdown", "screenshot"] : ["markdown"],
                run_js: render,
                url,
              },
              request: {
                method: "POST",
                url: "https://webapi.oxylabs.io/v1/scrape",
              },
            },
          ]);
          expect(sent[0]?.request.headers.has("authorization")).toBe(false);
          expect(page).toMatchObject({
            content: "# Hi",
            providerStatus: 200,
            requestId: "123",
            url: finalUrl,
          });
          expect(page.targetStatus).toBeUndefined();
        }
      })
  );

  it.effect("rejects unsupported requests before billing", () =>
    Effect.gen(function* unsupported() {
      const click = { selector: "button", type: "click" } as const;

      const reject = Effect.fnUntraced(function* reject<R>(
        provider: Layer.Layer<R, never, AnyConnection>,
        call: Effect.Effect<ManagedPageResult, ManagedPageError, R>
      ) {
        const { layer, sent } = fixture(provider, new Response());
        const failure = yield* call.pipe(Effect.provide(layer), Effect.flip);

        expect(failure._tag).toBe("InvalidInput");
        expect(sent).toHaveLength(0);
      });

      yield* reject(
        scrapeRender("surfsky"),
        Scrape.render(url, {
          actions: Array.from({ length: 11 }, () => click),
        })
      );
      yield* reject(
        scrapeFetch("oxylabs-scraper"),
        Scrape.fetch(url, { format: "markdown" })
      );
      yield* reject(
        scrapeRender("oxylabs-web"),
        Scrape.render(url, { actions: [click] })
      );
      yield* reject(scrapeFetch("scraperapi"), Scrape.fetch("file:///example"));
    })
  );

  it.effect(
    "classifies target blocks, provider limits and drift without leaking bodies or retrying",
    () =>
      Effect.gen(function* failures() {
        for (const [provider, response, tag] of [
          [scrapeRender("surfsky"), surfsky(403), "Blocked"],
          [
            scrapeRender("scraperapi"),
            new Response("private", { status: 404 }),
            "UpstreamDown",
          ],
          [
            scrapeRender("surfsky"),
            new Response("private", { status: 403 }),
            "UpstreamDown",
          ],
          [
            scrapeRender("scraperapi"),
            new Response("private", { status: 403 }),
            "QuotaExhausted",
          ],
          [
            scrapeRender("scraperapi"),
            new Response("private", { status: 500 }),
            "UpstreamDown",
          ],
          [
            scrapeRender("oxylabs-web"),
            new Response("private", { status: 429 }),
            "RateLimited",
          ],
          [
            scrapeRender("oxylabs-web"),
            Response.json({ results: [], status: 200 }),
            "SchemaDrift",
          ],
          [scrapeRender("surfsky"), new Response("private"), "SchemaDrift"],
        ] as const) {
          const { layer, sent } = fixture(provider, response);

          const error = yield* Scrape.render(url).pipe(
            Effect.provide(layer),
            Effect.flip
          );

          expect(error._tag).toBe(tag);
          expect(JSON.stringify(error)).not.toContain("private");
          expect(sent).toHaveLength(1);
        }
      })
  );

  it.effect(
    "rejects missing Markdown or screenshot data instead of returning HTML",
    () =>
      Effect.gen(function* requestedFormat() {
        const markdown = yield* Scrape.render(url, {
          format: "markdown",
        }).pipe(
          Effect.provide(fixture(scrapeRender("surfsky"), surfsky(200)).layer),
          Effect.flip
        );

        const screenshot = yield* Scrape.render(url, {
          screenshot: true,
        }).pipe(
          Effect.provide(
            fixture(scrapeRender("scraperapi"), new Response("html")).layer
          ),
          Effect.flip
        );

        expect(markdown._tag).toBe("SchemaDrift");
        expect(screenshot._tag).toBe("SchemaDrift");
      })
  );

  it.effect("bounds the whole ScraperAPI call including a stalled body", () =>
    Effect.gen(function* deadline() {
      const { layer, sent } = fixture(
        scrapeFetch("scraperapi"),
        new Response(new ReadableStream())
      );

      const fiber = yield* Scrape.fetch(url).pipe(
        Effect.provide(layer),
        Effect.flip,
        Effect.forkChild
      );

      yield* TestClock.adjust("79 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");

      const error = yield* Fiber.join(fiber);
      expect(error._tag).toBe("UpstreamDown");
      expect(sent).toHaveLength(1);
    })
  );
});
