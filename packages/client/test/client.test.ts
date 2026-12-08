import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Scraper } from "@scwrap/domain";
import { Effect, Redacted, Ref, Schema, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { ClientFailure, createClient } from "../src/index.js";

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
