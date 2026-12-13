import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Connection, Scraper } from "@scwrap/domain";
import { Effect, Layer, Redacted, Ref, Schema, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { Collection, Deployment, Folder } from "../../deploy/src/index.js";
import { ClientFailure, createClient } from "../src/index.js";
import type { Requirements } from "../src/index.js";

const definition = Scraper.make("numbers", {
  error: Schema.Never,
  input: Schema.Struct({ limit: Schema.FiniteFromString }),
  output: Schema.Struct({ price: Schema.FiniteFromString }),
});

const connection = {
  instance: "https://instance.test",
  token: Redacted.make("test-token"),
};

const record = {
  count: 1,
  digest: "worker-v1",
  endedAt: 2,
  error: null,
  implementationDigest: "node-v1",
  input: { limit: "7" },
  resultId: "result-1",
  revision: "v1",
  scraper: "scwrap/numbers",
  startedAt: 1,
  status: "completed",
};

describe("typed client", () => {
  const worker = Deployment.worker({
    implementation: Scraper.layer(definition, ({ limit }) =>
      Stream.succeed({ price: limit })
    ),
    module: import.meta.url,
    scraper: definition,
    services: Layer.empty,
  });

  const prices = Deployment.worker({
    implementation: Scraper.layer(definition, ({ limit }) =>
      Effect.as(Connection.of("firecrawl"), [{ price: limit }])
    ),
    module: import.meta.url,
    scraper: definition,
    services: Layer.empty,
  });

  const other = Scraper.make("numbers", {
    error: Schema.Never,
    input: Schema.Boolean,
    output: Schema.String,
  });

  const names = Deployment.worker({
    implementation: Scraper.layer(other, () => Stream.succeed("one")),
    module: import.meta.url,
    scraper: other,
    services: Connection.layer("browser-run", "default", () => Layer.empty),
  });

  const archive = Folder.make("archive", [worker]);
  const entries = [prices, archive] as const;
  const current = Folder.make("current", entries);
  const history = Folder.make("history", [names]);
  const folders = [current, history] as const;
  const shop = Collection.make("shop", folders);

  it.effect(
    "selects imported subtrees without changing their paths or schemas",
    () =>
      Effect.gen(function* selections() {
        const client = yield* createClient(connection, {
          all: [shop],
          now: [shop, current],
          previous: [shop, current, archive],
        });

        expectTypeOf<keyof typeof client.now>().toEqualTypeOf<
          "numbers" | "archive"
        >();
        expectTypeOf(client.now.numbers.stream)
          .parameter(0)
          .toEqualTypeOf<{ readonly limit: string }>();
        expectTypeOf<
          Stream.Success<ReturnType<typeof client.now.numbers.stream>>
        >().toEqualTypeOf<{ readonly price: number }>();
        expectTypeOf(client.all.history.numbers.stream)
          .parameter(0)
          .toEqualTypeOf<boolean>();
        expectTypeOf<
          Requirements<typeof client.all.history.numbers>
        >().toEqualTypeOf<Connection<"browser-run">>();
        expectTypeOf<Requirements<typeof client.now>>().toEqualTypeOf<
          Connection<"firecrawl">
        >();
        expectTypeOf<Requirements<typeof client.previous>>().toBeNever();
        expectTypeOf<Requirements<typeof client>>().toEqualTypeOf<
          Connection<"browser-run"> | Connection<"firecrawl">
        >();

        const scraper = "shop/current/archive/numbers";

        const http = HttpClient.make((request, url) => {
          const list = request.method === "GET";
          expect(url.pathname).toBe(
            `/scrapers/shop%2Fcurrent%2Farchive%2Fnumbers/${list ? "runs" : "run"}`
          );
          const result = { ...record, scraper };

          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                list ? { nextCursor: null, runs: [result] } : result
              )
            )
          );
        });

        yield* client.previous.numbers
          .start(record.input)
          .pipe(Effect.provideService(HttpClient.HttpClient, http));
        yield* client.all.current.archive.numbers
          .runs()
          .pipe(Effect.provideService(HttpClient.HttpClient, http));

        const failure = yield* client.now.numbers.result(record.resultId).pipe(
          Effect.flip,
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ ...record, scraper })
                )
              )
            )
          )
        );

        expect(failure.reason).toBe("Result identity mismatch");
      })
  );

  it.effect("rejects skipped and unrelated folders", () =>
    Effect.gen(function* invalidPaths() {
      const skipped = yield* createClient(connection, {
        // @ts-expect-error -- archive is not directly under shop
        bad: [shop, archive],
      }).pipe(Effect.flip);

      expect(skipped.reason).toContain("shop/archive");

      const unrelated = yield* createClient(connection, {
        // @ts-expect-error -- history is not under current
        bad: [shop, current, history],
      }).pipe(Effect.flip);

      expect(unrelated.reason).toContain("shop/current/history");
    })
  );

  it.effect(
    "decodes streamed rows and rejects invalid or truncated stored output",
    () =>
      Effect.gen(function* itemValidation() {
        const client = yield* createClient(connection);
        const scraper = client.scraper(definition);

        for (const body of ['{"price":false}\n', '{"price":"7"}\n{', ""]) {
          const failure = yield* Stream.runCollect(
            scraper.items(record.resultId)
          ).pipe(
            Effect.flip,
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    request.url.endsWith("/items")
                      ? new Response(body)
                      : Response.json(record)
                  )
                )
              )
            )
          );

          expect(failure.reason).toMatch(
            /Invalid item stream|Item count mismatch/u
          );
        }

        const empty = yield* Stream.runCollect(
          scraper.items(record.resultId)
        ).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  request.url.endsWith("/items")
                    ? new Response("")
                    : Response.json({ ...record, count: 0 })
                )
              )
            )
          )
        );

        expect(empty).toEqual([]);
      })
  );

  it.effect(
    "infers decoded types and rejects a mismatched result before reading items",
    () =>
      Effect.gen(function* mismatchedResult() {
        const calls = yield* Ref.make(0);
        const client = yield* createClient(connection);
        const scraper = client.scraper(definition);
        expectTypeOf(scraper.run)
          .parameter(0)
          .toEqualTypeOf<{ readonly limit: string }>();
        expectTypeOf<
          Stream.Success<ReturnType<typeof scraper.items>>
        >().toEqualTypeOf<{ readonly price: number }>();

        for (const changed of [
          { scraper: "scwrap/another" },
          { resultId: "different" },
        ]) {
          const result = yield* scraper.items(record.resultId).pipe(
            Stream.runCollect,
            Effect.flip,
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Ref.update(calls, (n) => n + 1).pipe(
                  Effect.as(
                    HttpClientResponse.fromWeb(
                      request,
                      Response.json({ ...record, ...changed })
                    )
                  )
                )
              )
            )
          );

          expect(result.reason).toMatch(/mismatch/u);
        }

        expect(yield* Ref.get(calls)).toBe(2);
      })
  );

  it.effect("preserves the status and error body of a rejected request", () =>
    Effect.gen(function* rejectedRequests() {
      const client = yield* createClient(connection);

      for (const [answer, expected] of [
        [
          Response.json(
            { code: "unauthorized", error: "Unauthorized" },
            { status: 401 }
          ),
          { code: "unauthorized", reason: "Unauthorized" },
        ],
        [
          Response.json(
            { code: "run_starting", error: "Still starting", extra: 1 },
            { status: 409 }
          ),
          { code: "run_starting", reason: "Still starting" },
        ],
        [
          new Response("Instance not initialized", { status: 503 }),
          { reason: "Instance rejected request" },
        ],
        [
          Response.json({ error: "no code" }, { status: 400 }),
          { reason: "Instance rejected request" },
        ],
      ] as const) {
        const failure = yield* client
          .scraper(definition)
          .run({ limit: "7" })
          .pipe(
            Effect.flip,
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(HttpClientResponse.fromWeb(request, answer))
              )
            )
          );

        expect(failure).toStrictEqual(
          new ClientFailure({ ...expected, status: answer.status })
        );
      }
    })
  );
});
