import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { Connection } from "../src/connection.js";
import { Scrape } from "../src/index.js";
import {
  oxylabsExtraction,
  scraperApiExtraction,
} from "../src/structured-extraction.js";
import {
  WebSearch,
  oxylabsWebSearch,
  scraperApiWebSearch,
} from "../src/web-search.js";

const fixture = (response: Response) => {
  const requests: Request[] = [];
  const names: string[] = [];

  const named = (name: string) => ({
    // oxlint-disable-next-line typescript/promise-function-async -- simulate the front desk's Promise boundary.
    fetch: (request: Request) => {
      names.push(name);
      requests.push(request);

      return Promise.resolve(response);
    },
  });

  const layer = Layer.merge(
    Layer.succeed(Connection.of("oxylabs-web"), {
      named,
      provider: "oxylabs-web",
    }),
    Layer.succeed(Connection.of("scraperapi"), {
      named,
      provider: "scraperapi",
    })
  );

  return { layer, names, requests };
};

const readBodies = (requests: Request[]) =>
  Effect.all(
    requests.map((request) => Effect.promise(request.json.bind(request)))
  );

const query = "cafés & tea";

const url = "https://example.org/product?a=1&b=2";

describe("WebSearch", () => {
  it.effect(
    "passes the locale and limit to Oxylabs and keeps the provider rank",
    () =>
      Effect.gen(function* ranked() {
        const { layer, names, requests } = fixture(
          Response.json({
            results: [
              {
                metadata: { position: 4 },
                outline: ["a", "b"],
                title: "Tea",
                url,
              },
            ],
            state: "done",
          })
        );

        const hits = yield* WebSearch.search({
          limit: 5,
          locale: "DE",
          query,
        }).pipe(
          Effect.provide(
            oxylabsWebSearch({ connection: "news" }).pipe(Layer.provide(layer))
          )
        );

        expect(names).toEqual(["news"]);
        expect(hits).toEqual([
          { position: 4, snippet: "a b", title: "Tea", url },
        ]);
        expect(requests[0]?.url).toBe("https://webapi.oxylabs.io/v1/search");
        expect(requests[0]?.method).toBe("POST");
        expect(requests[0]?.headers.has("authorization")).toBe(false);

        const bodies = yield* readBodies(requests);

        expect(bodies).toEqual([{ location: "DE", max_results: 5, query }]);
      })
  );

  it.effect(
    "limits organic hits locally and selects the Google domain without routing traffic",
    () =>
      Effect.gen(function* organic() {
        const { layer, requests } = fixture(
          Response.json({
            organic_results: [
              { link: url, position: 2, title: "One" },
              { link: url, position: 6, title: "Two" },
            ],
          })
        );

        const hits = yield* WebSearch.search({
          limit: 1,
          locale: "GB",
          query,
        }).pipe(
          Effect.provide(scraperApiWebSearch().pipe(Layer.provide(layer)))
        );

        expect(hits).toStrictEqual([
          { position: 2, snippet: undefined, title: "One", url },
        ]);
        expect(requests[0]?.url).toBe(
          "https://api.scraperapi.com/structured/google/search?query=caf%C3%A9s+%26+tea&tld=co.uk"
        );
        expect(requests[0]?.method).toBe("GET");
      })
  );

  it.effect("rejects invalid searches before making a billable request", () =>
    Effect.gen(function* invalid() {
      const { layer, requests } = fixture(Response.json({}));

      for (const options of [
        { query: " " },
        { limit: 0, query },
        { limit: 21, query },
        { locale: "AT", query },
      ] as const) {
        const error = yield* WebSearch.search(options).pipe(
          Effect.provide(scraperApiWebSearch().pipe(Layer.provide(layer))),
          Effect.flip
        );

        expect(error._tag).toBe("InvalidInput");
      }

      expect(requests).toHaveLength(0);
    })
  );

  it.effect("rejects malformed URLs, positions and envelopes", () =>
    Effect.gen(function* drift() {
      for (const body of [
        {},
        {
          organic_results: [{ link: "file:///bad", position: 1, title: "Tea" }],
        },
        { organic_results: [{ link: url, position: 0, title: "Tea" }] },
      ]) {
        const { layer } = fixture(Response.json(body));

        const error = yield* WebSearch.search({ query }).pipe(
          Effect.provide(scraperApiWebSearch().pipe(Layer.provide(layer))),
          Effect.flip
        );

        expect(error._tag).toBe("SchemaDrift");
      }
    })
  );

  it.effect(
    "classifies provider errors without retrying or copying error bodies",
    () =>
      Effect.gen(function* failures() {
        for (const [status, tag] of [
          [403, "QuotaExhausted"],
          [429, "RateLimited"],
          [500, "UpstreamDown"],
        ] as const) {
          const { layer, requests } = fixture(
            new Response("private", { status })
          );

          const error = yield* WebSearch.search({ query }).pipe(
            Effect.provide(scraperApiWebSearch().pipe(Layer.provide(layer))),
            Effect.flip
          );

          expect(error._tag).toBe(tag);
          expect(error.reason).not.toContain("private");
          expect(requests).toHaveLength(1);
        }
      })
  );
});

const product = Schema.Struct({ price: Schema.NumberFromString });

describe("Scrape.extract", () => {
  it.effect(
    "decodes the selected Oxylabs fields for built-in, prompt and schema extraction",
    () =>
      Effect.gen(function* modes() {
        const jsonSchema = { type: "object" };

        for (const [options, json] of [
          [{}, undefined],
          [{ prompt: "price" }, { prompt: "price" }],
          [{ jsonSchema }, { schema: jsonSchema }],
        ] as const) {
          const { layer, requests } = fixture(
            Response.json({
              results: [{ json: { extra: true, price: "42" } }],
              status: 200,
            })
          );

          const record = yield* Scrape.extract(url, product).pipe(
            Effect.provide(
              oxylabsExtraction(options).pipe(Layer.provide(layer))
            )
          );

          expectTypeOf(record).toEqualTypeOf<typeof product.Type>();
          expect(record).toStrictEqual({ price: 42 });
          expect(requests[0]?.url).toBe("https://webapi.oxylabs.io/v1/scrape");

          const bodies = yield* readBodies(requests);

          expect(bodies).toEqual([{ json, output: ["json"], url }]);
        }
      })
  );

  it.effect(
    "uses ScraperAPI autoparse or an existing latest or pinned parser",
    () =>
      Effect.gen(function* parser() {
        const data = { price: "7" };

        for (const [options, body, endpoint] of [
          [{}, data, "https://api.scraperapi.com/?autoparse=true&url="],
          [
            { parserId: "shop" },
            { result: data },
            "https://aiparser.scraperapi.com/parse/shop?url=",
          ],
          [
            { parserId: "shop", version: 0 },
            { result: data },
            "https://aiparser.scraperapi.com/parse/shop/0?url=",
          ],
        ] as const) {
          const { layer, requests } = fixture(Response.json(body));

          const record = yield* Scrape.extract(url, product).pipe(
            Effect.provide(
              scraperApiExtraction(options).pipe(Layer.provide(layer))
            )
          );

          expect(record).toStrictEqual({ price: 7 });
          expect(requests[0]?.url).toBe(endpoint + encodeURIComponent(url));
          expect(requests[0]?.method).toBe("GET");
        }
      })
  );

  it.effect("fails on missing vendor output or a changed record", () =>
    Effect.gen(function* changed() {
      for (const body of [
        { results: [], status: 200 },
        { results: [{ json: { cost: "23" } }], status: 200 },
      ]) {
        const { layer } = fixture(Response.json(body));

        const error = yield* Scrape.extract(url, product).pipe(
          Effect.provide(oxylabsExtraction().pipe(Layer.provide(layer))),
          Effect.flip
        );

        expect(error._tag).toBe("SchemaDrift");
      }
    })
  );
});
