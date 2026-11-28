import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Context, Effect, Layer, Ref, Schema, Stream } from "effect";

import { Blocked, Scraper, UpstreamDown } from "../src/index.js";
import { ScraperTest } from "../src/testing.js";

const Price = Schema.Struct({
  cents: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sku: Schema.NonEmptyString,
});

const Prices = Scraper.make("prices", {
  error: Blocked,
  input: Schema.Struct({ count: Schema.FiniteFromString }),
  output: Price,
});

class Shop extends Context.Service<
  Shop,
  { readonly price: (index: number) => Effect.Effect<number, Blocked> }
>()("test/Shop") {}

const priced = (count: number) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    (index) =>
      Effect.map(
        Shop.use((shop) => shop.price(index)),
        (cents) => ({ cents, sku: `sku-${index}` })
      )
  );

const shop = (refuseFrom: number) =>
  Layer.succeed(Shop, {
    price: (index) =>
      index < refuseFrom
        ? Effect.succeed(index * 100)
        : Effect.fail(new Blocked({ reason: `refused sku-${index}` })),
  });

describe("Scraper.layer", () => {
  it.effect("releases what an Effect handler acquires when the Run ends", () =>
    Effect.gen(function* scoped() {
      const log = yield* Ref.make<readonly string[]>([]);

      const note = (entry: string) =>
        Ref.update(log, (seen) => [...seen, entry]);

      const implementation = Scraper.layer(Prices, ({ count }) =>
        Effect.gen(function* session() {
          yield* Effect.acquireRelease(note("opened"), () => note("closed"));

          return yield* priced(count);
        })
      );

      expectTypeOf<
        Layer.Services<typeof implementation>
      >().toEqualTypeOf<Shop>();

      const run = yield* ScraperTest.run(Prices, { count: "2" }).pipe(
        Effect.provide(implementation.pipe(Layer.provide(shop(2))))
      );

      yield* note("run ended");

      expect(run).toStrictEqual({
        failure: null,
        items: [
          { cents: 0, sku: "sku-0" },
          { cents: 100, sku: "sku-1" },
        ],
      });
      expect(yield* Ref.get(log)).toStrictEqual([
        "opened",
        "closed",
        "run ended",
      ]);
    })
  );

  it.effect(
    "passes a Stream handler through, keeping the items before a declared failure",
    () =>
      Effect.gen(function* partial() {
        const implementation = Scraper.layer(Prices, ({ count }) =>
          Stream.range(0, count - 1).pipe(
            Stream.mapEffect((index) =>
              Effect.map(
                Shop.use((prices) => prices.price(index)),
                (cents) => ({ cents, sku: `sku-${index}` })
              )
            )
          )
        );

        const run = yield* ScraperTest.run(Prices, { count: "3" }).pipe(
          Effect.provide(implementation.pipe(Layer.provide(shop(1))))
        );

        expect(run.items).toStrictEqual([{ cents: 0, sku: "sku-0" }]);
        expect(run.failure).toStrictEqual(
          new Blocked({ reason: "refused sku-1" })
        );
      })
  );

  it.effect(
    "reports input the Definition rejects as an InvalidInput failure",
    () =>
      Effect.gen(function* invalid() {
        const run = yield* ScraperTest.run(Prices, { count: "three" }).pipe(
          Effect.provide(Scraper.layer(Prices, () => Stream.empty))
        );

        expect(run.failure?._tag).toBe("InvalidInput");
        expect(run.items).toStrictEqual([]);
      })
  );

  it("rejects a handler that fails with an undeclared error at compile time", () => {
    const undeclared = () =>
      Scraper.layer(Prices, () =>
        // @ts-expect-error -- UpstreamDown is not in the Prices error union
        // @effect-diagnostics-next-line missingEffectError:off -- the undeclared error is the point of this compile-time check
        Stream.fail(new UpstreamDown({ reason: "undeclared" }))
      );

    expect(undeclared).toBeTypeOf("function");
  });
});
