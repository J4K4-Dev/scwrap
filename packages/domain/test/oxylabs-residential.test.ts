import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { Connection, ProxiedHttpClient } from "../src/index.js";
import { oxylabsResidential } from "../src/oxylabs-residential.js";

describe("Oxylabs Residential", () => {
  it("leaves unsupported routes as requirements", () => {
    const routed = Effect.scoped(
      ProxiedHttpClient.route({ country: "AQ" })
    ).pipe(
      Effect.provide(oxylabsResidential().pipe(Layer.provide(Connection.local)))
    );

    expectTypeOf<Effect.Services<typeof routed>>().toEqualTypeOf<
      ProxiedHttpClient<"AQ">
    >();
  });

  it.effect(
    "routes through the named connection, skips uncovered countries and keeps target refusals",
    () =>
      Effect.gen(function* routed() {
        const sent: unknown[] = [];

        const connection = Layer.succeed(Connection.of("oxylabs-residential"), {
          named: (name) => ({
            // oxlint-disable-next-line typescript/promise-function-async -- a fake front desk answers a Promise.
            fetch: (request, route) => {
              sent.push({ name, route, url: request.url });

              return Promise.resolve(new Response(null, { status: 403 }));
            },
          }),
          provider: "oxylabs-residential",
        });

        const other = ProxiedHttpClient.layer(() =>
          Effect.succeed(
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(null))
              )
            )
          )
        );

        const providers = ProxiedHttpClient.firstAvailable(
          oxylabsResidential({ connection: "west" }),
          other
        ).pipe(Layer.provide(connection));

        const url = "https://example.test/";

        yield* Effect.gen(function* requests() {
          const de = yield* ProxiedHttpClient.route({
            country: "DE",
            session: "shared",
          });

          const aq = yield* ProxiedHttpClient.route({ country: "AQ" });

          expect((yield* de.get(url)).status).toBe(403);
          expect((yield* aq.get(url)).status).toBe(200);
        }).pipe(Effect.scoped, Effect.provide(providers));

        expect(sent).toEqual([
          { name: "west", route: { country: "DE", session: "shared" }, url },
        ]);
      })
  );
});
