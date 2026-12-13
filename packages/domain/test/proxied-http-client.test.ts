import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";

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
          ProxiedHttpClient.layer<"BR" | "US">(
            (route) => {
              routes.push(route.country ?? "any");

              return Effect.succeed(upstream);
            },
            { countries: ["BR", "US"] }
          )
        )
      );

      expect(routes).toStrictEqual(["BR", "US"]);
    })
  );

  it("leaves a country the provider cannot route to as a requirement", () => {
    const onlyUs = ProxiedHttpClient.layer<"US">(
      () => Effect.succeed(upstream),
      { countries: ["US"] }
    );

    const uncovered = brazilAndUs.pipe(Effect.provide(onlyUs));

    expectTypeOf<Effect.Services<typeof uncovered>>().toEqualTypeOf<
      ProxiedHttpClient<"BR">
    >();
  });
});

const proxy = (
  sent: string[],
  name: string,
  answer: (
    request: HttpClientRequest.HttpClientRequest
  ) => Effect.Effect<
    HttpClientResponse.HttpClientResponse,
    HttpClientError.HttpClientError
  >
) =>
  ProxiedHttpClient.layer(
    (route) =>
      Effect.succeed(
        HttpClient.make((request) => {
          sent.push(`${name}:${route.country ?? "any"}`);

          return answer(request);
        })
      ),
    { provider: name }
  );

const refused = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        description: "the front desk refused",
        request,
      }),
    })
  );

const answering =
  (status: number) => (request: HttpClientRequest.HttpClientRequest) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response("", { status }))
    );

const twoRequests = (country: "BR" | "US") =>
  Effect.scoped(
    Effect.gen(function* sendTwo() {
      const client = yield* ProxiedHttpClient.route({ country });
      const first = yield* client.get("https://example.com/1");
      const second = yield* client.get("https://example.com/2");

      return [first.status, second.status];
    })
  );

describe("ProxiedHttpClient.firstAvailable", () => {
  it.effect(
    "moves a route to the next provider when one cannot carry its requests, and keeps it there",
    () =>
      Effect.gen(function* fallsBack() {
        const sent: string[] = [];

        const statuses = yield* twoRequests("BR").pipe(
          Effect.provide(
            ProxiedHttpClient.firstAvailable(
              proxy(sent, "first", refused),
              proxy(sent, "second", answering(200))
            )
          )
        );

        expect(statuses).toStrictEqual([200, 200]);
        expect(sent).toStrictEqual(["first:BR", "second:BR", "second:BR"]);
      })
  );

  it.effect("keeps the site's own answer, even a refusal", () =>
    Effect.gen(function* keeps() {
      const sent: string[] = [];

      const statuses = yield* twoRequests("US").pipe(
        Effect.provide(
          ProxiedHttpClient.firstAvailable(
            proxy(sent, "first", answering(403)),
            proxy(sent, "second", answering(200))
          )
        )
      );

      expect(statuses).toStrictEqual([403, 403]);
      expect(sent).toStrictEqual(["first:US", "first:US"]);
    })
  );

  it.effect("routes a country only through providers that cover it", () =>
    Effect.gen(function* skips() {
      const sent: string[] = [];

      const onlyUs = ProxiedHttpClient.layer<"US">(
        (route) =>
          Effect.succeed(
            HttpClient.make((request) => {
              sent.push(`us:${route.country ?? "any"}`);

              return answering(200)(request);
            })
          ),
        { countries: ["US"], provider: "us" }
      );

      const statuses = yield* twoRequests("BR").pipe(
        Effect.provide(
          ProxiedHttpClient.firstAvailable(
            onlyUs,
            proxy(sent, "anywhere", answering(200))
          )
        )
      );

      expect(statuses).toStrictEqual([200, 200]);
      expect(sent).toStrictEqual(["anywhere:BR", "anywhere:BR"]);
    })
  );
});
