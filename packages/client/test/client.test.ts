import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Scraper } from "@scwrap/domain";
import { Effect, Redacted, Ref, Schema, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { createClient } from "../src/index.js";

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
  scraper: "numbers",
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
          { scraper: "another" },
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

  it.effect("preserves the status of a rejected HTTP request", () =>
    Effect.gen(function* rejectedRequests() {
      const client = yield* createClient(connection);

      for (const status of [400, 401, 503]) {
        const failure = yield* client
          .scraper(definition)
          .run({ limit: "7" })
          .pipe(
            Effect.flip,
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("Rejected", { status })
                  )
                )
              )
            )
          );

        expect(failure.status).toBe(status);
      }
    })
  );
});
