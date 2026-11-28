import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { ProxiedHttpClient } from "../src/index.js";

const upstream = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok")))
);

const brazilAndUs = Effect.scoped(
  Effect.gen(function* brazilAndUs() {
    yield* ProxiedHttpClient.route({ country: "BR" });
    yield* ProxiedHttpClient.route({ country: "US" });
  })
);

describe("ProxiedHttpClient", () => {
  it.effect("runs routes whose countries the provider covers", () =>
    Effect.gen(function* covered() {
      const routes: string[] = [];

      yield* brazilAndUs.pipe(
        Effect.provide(
          ProxiedHttpClient.layer<"BR" | "US">((route) => {
            routes.push(route.country ?? "any");

            return Effect.succeed(upstream);
          })
        )
      );

      expect(routes).toStrictEqual(["BR", "US"]);
    })
  );

  it("leaves a country the provider cannot route to as a requirement", () => {
    const onlyUs = ProxiedHttpClient.layer<"US">(() =>
      Effect.succeed(upstream)
    );

    const uncovered = brazilAndUs.pipe(Effect.provide(onlyUs));

    expectTypeOf<Effect.Services<typeof uncovered>>().toEqualTypeOf<
      ProxiedHttpClient<"BR">
    >();
  });
});
