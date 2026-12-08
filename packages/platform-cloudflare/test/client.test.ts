import { NodeCrypto } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { ClientFailure, createClient } from "@scwrap/client";
import { digest } from "@scwrap/deploy/protocol";
import { Scraper } from "@scwrap/domain";
import {
  Arbitrary,
  Effect,
  Redacted,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { RunnerFailure } from "../src/runner-protocol.js";
import { serveRuntimeRequest } from "../src/runtime.js";
import type { RuntimeEnvironment } from "../src/runtime.js";
import { ownersIn, resultsIn } from "./results.js";

class SoldOut extends Schema.TaggedError<SoldOut>()("SoldOut", {
  remaining: Schema.FiniteFromString,
}) {}

const definition = Scraper.make("numbers", {
  error: SoldOut,
  input: Schema.Struct({ limit: Schema.FiniteFromString }),
  output: Schema.Struct({ price: Schema.FiniteFromString }),
});

describe("remote typed client", () => {
  it.effect.prop(
    "round-trips codecs, decodes a declared failure and keeps it distinct from its valid prefix",
    {
      framed: Arbitrary.schema(Schema.Boolean),
      limit: Arbitrary.schema(
        Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 2 }))
      ),
      outcome: Arbitrary.schema(
        Schema.Literals(["completed", "drift", "declared"])
      ),
    },
    ({ framed, limit, outcome }) =>
      Effect.gen(function* clientRoundTrip() {
        const objects = yield* Ref.make(new Map<string, string>());

        const identity = {
          digest: "worker-v1",
          id: "scwrap/numbers",
          revision: "v1",
        };

        const rows: Schema.Json[] = [
          { price: String(limit + 13) },
          { price: String(limit * 3) },
        ];

        const fail = outcome !== "completed";

        const emitted = Stream.fromIterable(
          outcome === "drift" ? [...rows, { price: false }] : rows
        );

        const declared = new SoldOut({ remaining: limit });

        const failing: Stream.Stream<never, RunnerFailure | SoldOut> = framed
          ? Stream.fail(
              new RunnerFailure({
                failure: yield* Schema.encodeEffect(SoldOut)(declared),
                reason: "Sold out",
              })
            )
          : Stream.fail(declared);

        const ending = outcome === "declared" ? failing : Stream.empty;

        const installed = {
          "scwrap/numbers": {
            identity,
            release: {
              definition,
              stream: () => Stream.concat(emitted, ending),
            },
          },
        };

        const results = resultsIn(objects);
        const owned = yield* ownersIn(results, installed, { immediate: true });

        const env: RuntimeEnvironment = {
          RESULTS: results,
          owners: owned.owners,
          runTokens: [
            {
              admin: true,
              name: "default",
              sha256: yield* digest("test-instance"),
              user: "jakob",
            },
          ],
          sandbox: owned.sandbox,
        };

        const client = yield* createClient({
          instance: "https://instance.test",
          token: Redacted.make("test-instance"),
        });

        const scraper = client.scraper(definition);

        const transport = HttpClient.make((request) =>
          HttpClientRequest.toWeb(request).pipe(
            Effect.flatMap((web) =>
              serveRuntimeRequest(installed, "generation-v1", web, env)
            ),
            Effect.map((response) =>
              HttpClientResponse.fromWeb(request, response)
            ),
            Effect.provide(NodeCrypto.layer),
            Effect.orDie
          )
        );

        const program = Effect.gen(function* exerciseClient() {
          expect((yield* client.catalog()).scrapers).toEqual([
            {
              ...identity,
              deployedAt: null,
              owner: "scwrap",
              sharing: "private",
            },
          ]);
          const result = yield* scraper.run({ limit: String(limit) });
          expect(result.status).toBe(fail ? "failed" : "completed");
          expect(result.count).toBe(2);
          expect(result.input).toEqual({ limit: String(limit) });
          expect(result.error === null).toBe(!fail);
          expect(yield* scraper.result(result.resultId)).toEqual(result);
          expect(yield* scraper.runs()).toEqual({
            nextCursor: null,
            runs: [result],
          });
          expect(
            yield* Stream.runCollect(scraper.items(result.resultId))
          ).toEqual([{ price: limit + 13 }, { price: limit * 3 }]);

          const streamed = yield* Stream.runCollect(
            scraper.stream({ limit: String(limit) })
          ).pipe(Effect.result);

          if (outcome === "completed") {
            expect(streamed).toEqual(
              Result.succeed([{ price: limit + 13 }, { price: limit * 3 }])
            );
          } else if (outcome === "declared") {
            expect(streamed).toEqual(Result.fail(declared));
          } else {
            expect(streamed).toEqual(
              Result.fail(new ClientFailure({ reason: result.error ?? "" }))
            );
          }
        });

        const keyed = Effect.gen(function* keyedRun() {
          const once = yield* scraper.run(
            { limit: String(limit) },
            { idempotencyKey: "nightly-1" }
          );

          expect(
            yield* scraper.run(
              { limit: String(limit) },
              { idempotencyKey: "nightly-1" }
            )
          ).toEqual(once);
          expect((yield* scraper.runs()).runs).toHaveLength(3);
        });

        yield* Effect.andThen(program, keyed).pipe(
          Effect.provideService(HttpClient.HttpClient, transport)
        );
      })
  );
});
